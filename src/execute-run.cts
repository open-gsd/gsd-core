/**
 * The verbs of an execute-phase run (#7879): what it records for a plan and a wave, what the probes and the gates
 * read, and what each of them answers. A failure is a value with a reason; the router is what calls error().
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: run-context.cjs is an export= CommonJS module
import runContext = require('./run-context.cjs');
import { execGit } from './shell-command-projection.cjs';
import type { ProjectContext } from './project-context.cjs';

const { ERROR_REASON } = io;

type Reason = typeof ERROR_REASON[keyof typeof ERROR_REASON];
type Result<T> = { ok: true; value: T } | { ok: false; reason: Reason; message: string };

interface Clock { now(): number }
interface Dispatch { at: string; branch: string }
interface Wave { failures: string[]; head_before_merge?: string }

function good<T>(value: T): Result<T> {
  return { ok: true, value };
}
function fail<T = never>(reason: Reason, message: string): Result<T> {
  return { ok: false, reason, message };
}

/** A plan id of the plan index: one token that is safe in a path and in a commit scope. */
const PLAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WAVE_RE = /^[1-9][0-9]*$/;

const git = (cwd: string, args: string[]) => execGit(args, { cwd, env: { GIT_TERMINAL_PROMPT: '0' } });

function planId(plan: string): Result<string> {
  return PLAN_ID_RE.test(plan) ? good(plan) : fail(ERROR_REASON.INVALID_ARGUMENT, `not a plan id: "${plan.slice(0, 80)}"`);
}

// ─── What a run records ──────────────────────────────────────────────────────

/** Stores when and on which branch a plan was dispatched. A retry replaces the entry: the probes ask about it. */
function recordDispatch(
  ctx: ProjectContext,
  id: string,
  plan: string,
  { clock = Date }: { clock?: Clock } = {},
): Result<{ plan: string } & Dispatch> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const head = git(ctx.worktreeRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // A detached HEAD prints "HEAD" and an unborn one fails: both are stored as the ref that resolves to them.
  const branch = head.exitCode === 0 ? head.stdout.trim() : 'HEAD';
  const entry: Dispatch = { at: new Date(clock.now()).toISOString(), branch };
  const written = runContext.updateRunState(ctx, id, (state) => good({
    ...state,
    dispatches: { ...(state['dispatches'] as Record<string, Dispatch> | undefined), [plan]: entry },
  }), { clock });
  return written.ok ? good({ plan, ...entry }) : written;
}

interface WaveAnswer { wave: string; failures: string[]; head_before_merge: string | null; failure_count: number }

/** The stored wave, with the failures of each wave of this run counted. */
function waveAnswer(state: Record<string, unknown>, wave: string): WaveAnswer {
  const waves = (state['waves'] ?? {}) as Record<string, Wave>;
  return {
    wave,
    failures: waves[wave]?.failures ?? [],
    head_before_merge: waves[wave]?.head_before_merge ?? null,
    failure_count: Object.values(waves).reduce((sum, entry) => sum + entry.failures.length, 0),
  };
}

/** Records a failed gate or the head before the merge of one wave, or only reads the wave. */
function waveState(
  ctx: ProjectContext,
  id: string,
  wave: string,
  { failure, markMerge, clock = Date }: { failure?: string | null; markMerge?: boolean; clock?: Clock } = {},
): Result<WaveAnswer> {
  if (!WAVE_RE.test(wave)) return fail(ERROR_REASON.INVALID_ARGUMENT, `not a wave number: "${wave.slice(0, 80)}"`);
  const failed = failure ?? null;
  if (failed !== null && !['install', 'build', 'test'].includes(failed)) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `--failure takes install, build or test, not "${failed.slice(0, 80)}"`);
  }
  if (failed === null && !markMerge) {
    const loaded = runContext.readRun(ctx, id);
    return loaded.ok ? good(waveAnswer(loaded.value.record.state ?? {}, wave)) : loaded;
  }
  let head: string | null = null;
  if (markMerge) {
    const resolved = git(ctx.worktreeRoot, ['rev-parse', '--verify', 'HEAD']);
    if (resolved.exitCode !== 0) return fail(ERROR_REASON.INVALID_ARGUMENT, 'HEAD has no commit to record before the merge');
    head = resolved.stdout.trim();
  }
  const written = runContext.updateRunState(ctx, id, (state) => {
    const waves = { ...(state['waves'] as Record<string, Wave> | undefined) };
    const entry: Wave = { ...waves[wave], failures: [...(waves[wave]?.failures ?? [])] };
    if (failed !== null) entry.failures.push(failed);
    if (head !== null) entry.head_before_merge = head;
    waves[wave] = entry;
    return good({ ...state, waves });
  }, { clock });
  return written.ok ? good(waveAnswer(written.value, wave)) : written;
}

/** Replaces the collected test files of the run with the lines of `text`. */
function setTestFiles(ctx: ProjectContext, id: string, text: string): Result<{ test_files: string[] }> {
  const files = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  const written = runContext.updateRunState(ctx, id, (state) => good({ ...state, test_files: files }));
  return written.ok ? good({ test_files: files }) : written;
}

export = {
  recordDispatch,
  waveState,
  setTestFiles,
};
