/**
 * The verbs of an execute-phase run (#7879): what it records for a plan and a wave, what the probes and the gates
 * read, and what each of them answers. A failure is a value with a reason; the router is what calls error().
 *
 * A gate answers `block`, `reason` and `message`. Evidence that cannot be read never passes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: run-context.cjs is an export= CommonJS module
import runContext = require('./run-context.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: phase.cjs is an export= CommonJS module
import phaseMod = require('./phase.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: phase-locator.cjs is an export= CommonJS module
import phaseLocator = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: plan-scan.cjs is an export= CommonJS module
import planScan = require('./plan-scan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: plan-document.cjs is an export= CommonJS module
import planDocument = require('./plan-document.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: core-utils.cjs is an export= CommonJS module
import coreUtils = require('./core-utils.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: config-value-resolver.cjs is an export= CommonJS module
import configValueResolver = require('./config-value-resolver.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: loop-resolver.cjs is an export= CommonJS module
import loopResolver = require('./loop-resolver.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: gate-predicate-evaluator.cjs is an export= CommonJS module
import predicateEvaluator = require('./gate-predicate-evaluator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: roadmap-parser.cjs is an export= CommonJS module
import roadmapParser = require('./roadmap-parser.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: config.cjs is an export= CommonJS module
import config = require('./config.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: roadmap.cjs is an export= CommonJS module
import roadmap = require('./roadmap.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: verification.cjs is an export= CommonJS module
import verification = require('./verification.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7879: normalize-test-command.cjs is an export= CommonJS module
import normalizeTestCommand = require('./normalize-test-command.cjs');
import { runRegressionGate } from './regression-gate.cjs';
import { splitLines } from './text-lines.cjs';
import { buildPredicateDeps } from './gate-predicate.cjs';
import { resolveEvaluationScope } from './gate-evaluation-scope.cjs';
import { resolveProtectedBranchStatus } from './git-base-branch.cjs';
import { execGit, platformEnsureDir, platformRemoveSync, platformWriteSync, shellSingleQuote } from './shell-command-projection.cjs';
import { resolveProjectContext, type ProjectContext } from './project-context.cjs';

const { ERROR_REASON } = io;
const { planningDir } = planningWorkspace;
const { findUnsummarizedPlans } = coreUtils;

type Reason = typeof ERROR_REASON[keyof typeof ERROR_REASON];
type Result<T> = { ok: true; value: T } | { ok: false; reason: Reason; message: string };

interface Clock { now(): number }
interface Dispatch { at: string; branch: string }
interface Wave { failures: string[]; head_before_merge?: string; install_failed?: true }
/** What a gate of this file found. src/gate-execute-run.cts makes the gate verdict of it (ADR-5057 §4). */
interface Judgement { outcome: 'pass' | 'block' | 'advisory' | 'unreadable'; block: boolean; payload: Record<string, unknown> }

function judgement(outcome: Judgement['outcome'], block: boolean, payload: Record<string, unknown>): Judgement {
  return { outcome, block, payload };
}

function good<T>(value: T): Result<T> {
  return { ok: true, value };
}
function fail<T = never>(reason: Reason, message: string): Result<T> {
  return { ok: false, reason, message };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const WAVE_RE = /^[1-9][0-9]*$/;

const git = (cwd: string, args: string[]) => execGit(args, { cwd, env: { GIT_TERMINAL_PROMPT: '0' } });

function planId(plan: string): Result<string> {
  return planScan.isRunPlanId(plan) ? good(plan) : fail(ERROR_REASON.INVALID_ARGUMENT,
    `not a plan id: "${plan.slice(0, 80)}". Rename the plan file: a letter or a digit first, then letters, digits, ".", "_" and "-".`);
}

/** One configured value by its dotted key, of the layers that `config-get` reads. */
function setting(ctx: ProjectContext, key: string): unknown {
  const found = configValueResolver.resolveConfigValue(key, { cwd: ctx.projectRoot, allowUndeclared: true, quiet: true });
  return found.found ? found.value : undefined;
}

/** A configured positive number, else `fallback`: a duration or a count of zero is never a setting. */
function numberSetting(ctx: ProjectContext, key: string, fallback: number): number {
  const value = setting(ctx, key);
  const number = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

// ─── What a run records ──────────────────────────────────────────────────────

/** Stores when and on which branch a plan was dispatched. A retry replaces the entry: the probes ask about it. */
function recordDispatch(
  ctx: ProjectContext,
  id: string,
  plan: string,
  { clock = Date }: { clock?: Clock } = {},
): Result<{ plan: string; unit: string; summary_file: string | null; file_part: string } & Dispatch> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  // A plan without a unit or a SUMMARY name of its own, or one that shares them with another live plan, is not dispatched.
  const refusal = run.value.phaseDir === '' ? null : planScan.planNameRefusal(run.value.phase, fileOfPlan(plan));
  if (refusal !== null) return fail(ERROR_REASON.INVALID_ARGUMENT, refusal);
  const unit = planUnit(run.value, plan);
  if (!unit.ok) return unit;
  const names = namesOfPlan(run.value, plan);
  const head = git(ctx.worktreeRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // A detached HEAD prints "HEAD" and an unborn one fails: both are stored as the ref that resolves to them.
  const branch = head.exitCode === 0 ? head.stdout.trim() : 'HEAD';
  const entry: Dispatch = { at: new Date(clock.now()).toISOString(), branch };
  const written = runContext.updateRunState(ctx, id, (state) => good({
    ...state,
    dispatches: { ...(state['dispatches'] as Record<string, Dispatch> | undefined), [plan]: entry },
  }), { clock });
  return written.ok ? good({ plan, ...entry, unit: unit.value.planId, summary_file: names.summary, file_part: names.file }) : written;
}

interface WaveAnswer { wave: string; failures: string[]; head_before_merge: string | null; install_failed: boolean; failure_count: number }

/** The stored wave, with the failures of each wave of this run counted. */
function waveAnswer(state: Record<string, unknown>, wave: string): WaveAnswer {
  const waves = (state['waves'] ?? {}) as Record<string, Wave>;
  return {
    wave,
    failures: waves[wave]?.failures ?? [],
    head_before_merge: waves[wave]?.head_before_merge ?? null,
    install_failed: waves[wave]?.install_failed === true,
    failure_count: Object.values(waves).reduce((sum, entry) => sum + entry.failures.length, 0),
  };
}

/**
 * #3174: a wave merges only onto the branch of its newest dispatch. A branch name can hold any character a shell
 * reads, so the two are compared here and the name is never pasted into a command. No dispatch record: no check.
 */
function onDispatchBranch(ctx: ProjectContext, id: string): Result<null> {
  const loaded = runContext.readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const dispatches = Object.values((loaded.value.record.state?.['dispatches'] ?? {}) as Record<string, Dispatch>);
  const expected = dispatches.sort((a, b) => a.at.localeCompare(b.at)).at(-1)?.branch;
  if (expected === undefined) return good(null);
  const head = git(ctx.worktreeRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const actual = head.exitCode === 0 ? head.stdout.trim() : '';
  return actual === expected
    ? good(null)
    : fail(ERROR_REASON.INVALID_ARGUMENT,
      `FATAL: orchestrator on '${actual}' but expected '${expected}' before worktree cleanup — refusing to merge (#3174-class drift)`);
}

/**
 * Records a failed gate, the head before the merge or a finished install of one wave, or only reads the wave. A
 * failed install and a finished one both use up the recorded head, so that one recorded head serves one gate.
 */
function waveState(
  ctx: ProjectContext,
  id: string,
  wave: string,
  { failure, markMerge, installed, clock = Date }:
  { failure?: string | null; markMerge?: boolean; installed?: boolean; clock?: Clock } = {},
): Result<WaveAnswer> {
  if (!WAVE_RE.test(wave)) return fail(ERROR_REASON.INVALID_ARGUMENT, `not a wave number: "${wave.slice(0, 80)}"`);
  const failed = failure ?? null;
  if (failed !== null && !['install', 'build', 'test'].includes(failed)) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `--failure takes install, build or test, not "${failed.slice(0, 80)}"`);
  }
  if (installed && failed !== null) return fail(ERROR_REASON.FLAG_CONFLICT, '--installed and --failure cannot both be given');
  if (failed === null && !markMerge && !installed) {
    const loaded = runContext.readRun(ctx, id);
    return loaded.ok ? good(waveAnswer(loaded.value.record.state ?? {}, wave)) : loaded;
  }
  let head: string | null = null;
  if (markMerge) {
    const pinned = onDispatchBranch(ctx, id);
    if (!pinned.ok) return pinned;
    const resolved = git(ctx.worktreeRoot, ['rev-parse', '--verify', 'HEAD']);
    if (resolved.exitCode !== 0) return fail(ERROR_REASON.INVALID_ARGUMENT, 'HEAD has no commit to record before the merge');
    head = resolved.stdout.trim();
  }
  const written = runContext.updateRunState(ctx, id, (state) => {
    const waves = { ...(state['waves'] as Record<string, Wave> | undefined) };
    const entry: Wave = { ...waves[wave], failures: [...(waves[wave]?.failures ?? [])] };
    if (failed !== null) entry.failures.push(failed);
    if (installed) delete entry.install_failed;
    if (failed === 'install') entry.install_failed = true;
    if (installed || failed === 'install') delete entry.head_before_merge;
    if (head !== null) entry.head_before_merge = head;
    waves[wave] = entry;
    return good({ ...state, waves });
  }, { clock });
  return written.ok ? good(waveAnswer(written.value, wave)) : written;
}

/** A shell metacharacter, a quote, a backslash or a whitespace/control character: never part of a test file name. */
const UNSAFE_TEST_FILE_RE = /[&|<>^%\"'$;\\`() \t\r\n\x00-\x1f\x7f]/;

/** Whether `file` may reach a shell string (the pytest command of the regression gate). */
function isUnsafeTestFile(file: string): boolean {
  return file === '' || UNSAFE_TEST_FILE_RE.test(file);
}

function unsafeTestFileRefusal(file: string): Result<never> {
  return fail(ERROR_REASON.INVALID_ARGUMENT,
    `not a test file name: "${file.slice(0, 80)}". A test file name may not carry shell metacharacters (& | < > ^ % " ' $ ; \\ \` ( )), whitespace or control characters.`);
}

/** Replaces the collected test files of the run with the lines of `text`. */
function setTestFiles(ctx: ProjectContext, id: string, text: string): Result<{ test_files: string[] }> {
  const files = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  const unsafe = files.find(isUnsafeTestFile);
  if (unsafe !== undefined) return unsafeTestFileRefusal(unsafe);
  const written = runContext.updateRunState(ctx, id, (state) => good({ ...state, test_files: files }));
  return written.ok ? good({ test_files: files }) : written;
}

// ─── The plan of a run ───────────────────────────────────────────────────────

interface RunOfPlan {
  values: Record<string, unknown>;
  state: Record<string, unknown>;
  phaseDir: string;
  padded: string;
  /** What the plan names are read with. Without a phase folder, the padded phase number stands for it. */
  phase: ReturnType<typeof phaseLocator.planPhaseAt>;
}

/** The stored values of a run, its phase folder ('' when the phase has none) and its padded phase number. */
function runOf(ctx: ProjectContext, id: string): Result<RunOfPlan> {
  const loaded = runContext.readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const { values, state } = loaded.value.record;
  const phaseDir = runContext.runValue(ctx, id, 'phase_dir');
  if (!phaseDir.ok) return phaseDir;
  const padded = runContext.runValue(ctx, id, 'phase_padded');
  if (!padded.ok) return padded;
  const phase = phaseLocator.planPhaseAt(ctx, String(phaseDir.value || padded.value), String(values['phase']));
  return good({ values, state: state ?? {}, phaseDir: String(phaseDir.value), padded: String(padded.value), phase });
}

type PlanEntry = Record<string, unknown> & { id: string };

/** The entry of `plan` in the plan index of the phase, or why there is none. */
function indexedPlan(ctx: ProjectContext, run: RunOfPlan, plan: string): { entry: PlanEntry } | { reason: string; message: string } {
  const index = phaseMod.readPlanIndex(ctx, String(run.values['phase']));
  if (typeof index['error'] === 'string') return { reason: 'plan-index-error', message: index['error'] };
  const entry = (index['plans'] as PlanEntry[]).find((candidate) => candidate.id === plan);
  return entry === undefined
    ? { reason: 'plan-not-indexed', message: supersededPlan(run, plan) ?? `plan ${plan} is not in the plan index of phase ${run.padded}` }
    : { entry };
}

/** The plan files of the phase of a run; none without a phase folder. */
const planScanOf = (run: RunOfPlan) =>
  run.phaseDir === '' ? { allPlanFiles: [], planFiles: [], summaryFiles: [] } : planScan.scanPhasePlans(run.phaseDir);
const supersededPlan = (run: RunOfPlan, plan: string): string | null =>
  planScan.supersededRefusal(planScanOf(run), fileOfPlan(plan));

/** The SUMMARY file of `plan`, paired by the rule that the plan index counts with; null when there is none. */
function summaryOf(phaseDir: string, plan: string): string | null {
  if (phaseDir === '') return null;
  const scan = planScan.scanPhasePlans(phaseDir);
  const planFile = planScan.scheduledPlanFiles(scan).find((file) => planDocument.planIdFromFile(file) === plan);
  if (planFile === undefined) return null;
  const phase = planScan.pairingPhase(phaseDir);
  const summary = scan.summaryFiles.find((file) => findUnsummarizedPlans([planFile], [file], phase).length === 0);
  return summary === undefined ? null : path.join(phaseDir, summary);
}

/** The plan file that the index gives the id `plan` for. */
const fileOfPlan = (plan: string): string => (plan.startsWith('plans/') ? plan : `${plan}-PLAN.md`);
/** The names of `plan`. A run without a phase folder has no plan files, and its phase number stands for the folder. */
function namesOfPlan(run: RunOfPlan, plan: string) {
  const live = run.phaseDir === '' ? [] : planScan.scanPhasePlans(run.phaseDir).planFiles;
  return planScan.planNames(run.phase, fileOfPlan(plan), live);
}

/** The unit that the commit scope of a plan is asked for. A plan without one is refused: it is not "no commits". */
function planUnit(run: RunOfPlan, plan: string): Result<{ kind: 'plan'; planId: string }> {
  const retired = supersededPlan(run, plan);
  if (retired !== null) return fail(ERROR_REASON.INVALID_ARGUMENT, retired);
  const { unit } = namesOfPlan(run, plan);
  return unit === null
    ? fail(ERROR_REASON.INVALID_ARGUMENT, planScan.noPlanNumber(run.phase, fileOfPlan(plan), planScanOf(run)))
    : good({ kind: 'plan', planId: unit });
}

/** What a message about the commits of `plan` adds when another plan of the phase has the same unit. */
function sharedUnit(run: RunOfPlan, plan: string, unit: string): string {
  if (run.phaseDir === '') return '';
  const scan = planScan.scanPhasePlans(run.phaseDir);
  const others = planScan.scheduledPlanFiles(scan)
    .map(planScan.planNameTable(run.phase, scan.planFiles))
    .filter((names) => names.id !== plan && names.unit !== null && planScan.sameUnit(names.unit, unit))
    .map((names) => planScan.printableName(names.id));
  return others.length === 0 ? ''
    : `Plan ${others.join(', ')} has the same commit unit ${planScan.printableName(unit)}, so these commits can be its work. `
      + 'Check which plan made them before you choose, and give one of the plans another number.';
}

const dispatchOf = (run: RunOfPlan, plan: string): Dispatch | undefined =>
  (run.state['dispatches'] as Record<string, Dispatch> | undefined)?.[plan];

// ─── The probes of a dispatched plan ─────────────────────────────────────────

/** Whether the plan of the newest dispatch is done, blocked or open (#7580). */
function planCompletion(ctx: ProjectContext, id: string, plan: string): Result<Judgement> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  const facts = { summary_exists: false, summary_is_new: false, commits_found: false };
  const unknown = (reason: string, message: string): Result<Judgement> =>
    good(judgement('advisory', false, { state: 'unknown', reason, message, ...facts }));
  const unit = planUnit(run.value, plan);
  // A plan file that no run can dispatch is refused by name: its missing dispatch record says nothing.
  if (!unit.ok && run.value.phaseDir !== '' && fs.existsSync(path.join(run.value.phaseDir, fileOfPlan(plan)))) return unit;
  const dispatch = dispatchOf(run.value, plan);
  if (dispatch === undefined) return unknown('no-dispatch-record', `the run holds no dispatch of plan ${plan}`);
  const indexed = indexedPlan(ctx, run.value, plan);
  if (!('entry' in indexed)) return unknown(indexed.reason, indexed.message);
  if (!unit.ok) return unit;
  const summary = summaryOf(run.value.phaseDir, plan);
  if (summary !== null) {
    facts.summary_exists = true;
    // Whole seconds: not every file system keeps a smaller part of the file time.
    facts.summary_is_new = Math.floor(fs.statSync(summary).mtimeMs / 1000) >= Math.floor(Date.parse(dispatch.at) / 1000);
  }
  const scope = resolveEvaluationScope(ctx, unit.value, {
    ref: dispatch.branch, commitsOnly: true, committedSince: '1 hour ago',
  });
  if (scope.status === 'unresolvable') {
    return good(judgement('unreadable', false, {
      state: 'unavailable', reason: scope.reason,
      message: `the commits of plan ${plan} could not be determined (${scope.reason})`, ...facts,
    }));
  }
  facts.commits_found = scope.commits.length > 0;
  // A SUMMARY that the index does not count declares `status: blocked`.
  const recorded = indexed.entry['has_summary'] === true;
  let state = 'open';
  if (facts.summary_exists && !recorded && facts.summary_is_new) state = 'blocked';
  else if (recorded && facts.commits_found) state = 'complete';
  const message = facts.commits_found ? sharedUnit(run.value, plan, unit.value.planId) : '';
  return good(judgement('pass', false, { state, reason: null, message, ...facts }));
}

/** The newest commit of a branch: its sha and its committer time in milliseconds, or null. */
function tipOf(ctx: ProjectContext, branch: string): { sha: string; time: number } | null {
  const tip = git(ctx.worktreeRoot, ['log', '-1', '--format=%H %ct', branch, '--']);
  const [sha, seconds] = tip.stdout.trim().split(' ');
  return tip.exitCode === 0 && sha !== undefined && seconds !== undefined ? { sha, time: Number(seconds) * 1000 } : null;
}

/** How long a dispatched plan has shown no progress, and whether that is a stall. */
function planProgress(
  ctx: ProjectContext,
  id: string,
  plan: string,
  { clock = Date, harnessWorktree = false }: { clock?: Clock; harnessWorktree?: boolean } = {},
): Result<Judgement> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  const dispatch = dispatchOf(run.value, plan);
  if (dispatch === undefined) {
    return good(judgement('advisory', false, {
      last_plan_commit: null, last_branch_commit: null, idle_minutes: null, stalled: false, reason: 'no-dispatch-record',
    }));
  }
  // Across every branch for a harness worktree only (#6117): its executor commits on its own branch until the wave
  // merges. Any other plan is read on the branch of its dispatch. A scope that cannot be read is no progress.
  const unit = planUnit(run.value, plan);
  if (!unit.ok) return unit;
  const scope = resolveEvaluationScope(ctx, unit.value, {
    ...(harnessWorktree ? { allBranches: true } : { ref: dispatch.branch }), commitsOnly: true, committedSince: dispatch.at,
  });
  const read = scope.status !== 'unresolvable';
  const tip = tipOf(ctx, dispatch.branch);
  const planTime = read && typeof scope.latestCommitTime === 'number' ? scope.latestCommitTime * 1000 : 0;
  const latest = Math.max(Date.parse(dispatch.at), tip?.time ?? 0, planTime);
  const idle = Math.max(0, Math.floor((clock.now() - latest) / 60_000));
  const limit = numberSetting(ctx, 'executor.stall_threshold_minutes', 10);
  return good(judgement('pass', false, {
    last_plan_commit: read ? scope.commits[0]?.sha ?? null : null,
    last_branch_commit: tip?.sha ?? null,
    idle_minutes: idle,
    stalled: idle >= limit && summaryOf(run.value.phaseDir, plan) === null,
    reason: read ? null : scope.reason,
  }));
}

// ─── A phase whose plans all have a SUMMARY ──────────────────────────────────

/**
 * #6096, #7879: what `verification all-summarized --run` answers. The filters are the `--wave` and `--gaps-only` of
 * the run; the plan index, the roadmap checkbox and the report of the phase folder are read here. A plan index or a
 * ROADMAP.md that cannot be read is a failure, never a decision.
 */
function allSummarized(ctx: ProjectContext, id: string): Result<Record<string, unknown>> {
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  const { values, phaseDir, padded } = run.value;
  // A file that cannot be read throws: the call fails with the reader's own error.
  const index: Record<string, unknown> = phaseMod.readPlanIndex(ctx, String(values['phase']));
  const analyzed = roadmap.analyzeRoadmap(ctx);
  if (typeof index['error'] === 'string') return fail(ERROR_REASON.PHASE_NOT_FOUND, index['error']);
  if (analyzed.error !== undefined) return fail(ERROR_REASON.PHASE_NOT_FOUND, analyzed.error);
  const wanted = roadmap.foldPhaseId(padded);
  const facts = {
    filterActive: values['gaps_only'] === true || Boolean(values['wave']),
    ...verification.planIndexSkipFacts(index),
    phaseMarked: analyzed.phases.find((phase) => roadmap.foldPhaseId(phase.number) === wanted)?.roadmap_complete === true,
  };
  // The three exits of the plan index never read the report.
  const report = facts.filterActive || facts.blockedSkip || facts.notReadySkip
    ? null
    : verification.readStatusAsGiven(ctx, phaseDir);
  return good({
    status: null, next_action: null, next_command: null,
    ...report,
    decision: verification.decideAllSummarized(facts, report),
  });
}

// ─── Gates ───────────────────────────────────────────────────────────────────

/** One gate answer. `message` is empty for a pass that has nothing to say. */
function answer(block: boolean, reason: string | null, message: string, more: Record<string, unknown> = {}): Result<Judgement> {
  return good(judgement(block ? 'block' : 'pass', block, { block, reason, message, ...more }));
}

/** The async-job manifests that name `plan` as their `plan_id` (docs/reference/planning-artifacts.md). */
function manifestsOf(ctx: ProjectContext, plan: string): string[] {
  const folders = new Set([path.join(planningDir(ctx), 'async-jobs'), path.join(ctx.projectRoot, '.planning', 'async-jobs')]);
  const named = new RegExp(`"plan_id"\\s*:\\s*"${plan.replace(/\./g, '\\.')}"`);
  const found: string[] = [];
  for (const folder of folders) {
    let names: string[];
    try {
      names = fs.readdirSync(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const file = path.join(folder, name);
      if (named.test(fs.readFileSync(file, 'utf-8'))) found.push(file);
    }
  }
  return found;
}

function parses(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, 'utf-8'));
    return true;
  } catch {
    return false;
  }
}

/** Blocks a dispatch over commits of the plan that no SUMMARY records. */
function safeResume(ctx: ProjectContext, id: string, plan: string): Result<Judgement> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  const found = planUnit(run.value, plan);
  if (!found.ok) return found;
  const unit = found.value;
  // Anchored on the commit subject (#4003, #4619, #4748), reachable from this branch only, and bounded to the
  // latest reachable tag, so a commit of an earlier milestone does not count.
  const scope = resolveEvaluationScope(ctx, unit, { commitsOnly: true, milestoneBound: true, maxCommits: 30 });
  // "Could not look" is not "no commits" (#5170).
  if (scope.status === 'unresolvable') {
    return answer(true, 'commit-scope-unavailable',
      `SAFE-RESUME GATE: could not resolve the plan's commits (${scope.reason}); not dispatching an executor on an unknown resume state.`);
  }
  if (scope.commits.length === 0) return answer(false, null, '');
  let manifests: string[];
  try {
    if (summaryOf(run.value.phaseDir, plan) !== null) return answer(false, null, '');
    manifests = manifestsOf(ctx, unit.planId);
  } catch (error) {
    return answer(true, 'evidence-unreadable', `SAFE-RESUME GATE: could not read the state of plan ${plan}: ${messageOf(error)}`);
  }
  if (manifests.length === 1 && parses(manifests[0])) {
    return answer(false, 'external-job-waiting',
      `Plan ${plan} waits for an external job (${manifests[0]}). Reconcile it; never dispatch it again.`);
  }
  if (manifests.length > 0) {
    return answer(true, 'async-manifest-conflict',
      `SAFE-RESUME GATE: could not use the async-job manifests of plan ${plan}: ${manifests.join(', ')}. Resolve them first.`);
  }
  const commits = scope.commits.map((c) => `  ${c.sha.slice(0, 10)} ${c.subject}`).join('\n');
  const shared = sharedUnit(run.value, plan, unit.planId);
  return answer(true, 'commits-without-summary',
    `SAFE-RESUME GATE: plan ${plan} has commits and its SUMMARY.md is missing:\n${commits}\n`
    + 'A new executor risks duplicate work. Choose one: close out manually (inspect the commits, write SUMMARY.md, update '
    + 'STATE and ROADMAP), re-execute from scratch (revert or supersede the partial commits first), or mark-and-skip '
    + '(only with explicit confirmation).'
    + ` The SUMMARY file of this plan is ${namesOfPlan(run.value, plan).summary} in the phase folder.${shared ? ` ${shared}` : ''}`, { commits: scope.commits.map((c) => c.sha) });
}

/** A branch that a worktree dispatch of an agent made. The path is no test: a user can work below .claude/worktrees. */
const AGENT_BRANCH_RE = /^((worktree-)?agent-|worktree-wf_)/;

/** A ref name for a printed command: quoted when it has a character that a shell reads. */
const shellWord = (name: string): string => (/^[A-Za-z0-9._\/-]+$/.test(name) ? name : shellSingleQuote(name));

/** #1856: what an agent worktree holds that is nowhere else. Each call is a diagnostic: a failure leaves a part out. */
function strandedWork(root: string, branch: string): string {
  const read = (args: string[]): string => {
    const result = git(root, args);
    return result.exitCode === 0 ? result.stdout : '';
  };
  const listed = (lines: string[], total: number): string[] =>
    [...lines.slice(0, 20).map((line) => `    ${line}`), ...(total > 20 ? [`    … and ${total - 20} more`] : [])];
  const upstream = read(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const base = [upstream, 'origin/next', 'origin/main', 'next', 'main', 'master']
    .find((ref) => ref !== '' && git(root, ['rev-parse', '--verify', '--quiet', ref]).exitCode === 0) ?? '';
  // Counted before the list is cut, so a long list reports its true size.
  const ahead = base === '' ? 0 : Number(read(['rev-list', '--count', `${base}..HEAD`])) || 0;
  // The first line of `--branch` is a header: without it the seam would trim the first column of the first change.
  const dirty = read(['status', '--porcelain', '--branch']).split('\n').slice(1).filter((line) => line !== '');
  if (ahead === 0 && dirty.length === 0) return '';
  const lines = ['', '── Handoff: what is in this worktree (#1856) ──'];
  if (ahead > 0) {
    lines.push(`  ${ahead} commit(s) on '${branch}' not on '${base}':`,
      ...listed(read(['log', '-20', '--oneline', '--no-decorate', `${base}..HEAD`]).split('\n'), ahead),
      '  These live ONLY on this branch. Switching away without integrating loses them.');
  }
  if (dirty.length > 0) lines.push(`  ${dirty.length} uncommitted change(s) still in this worktree:`, ...listed(dirty, dirty.length));
  lines.push('', '  To integrate before continuing:');
  if (dirty.length > 0) lines.push("    1. git add -A && git commit -m 'chore(recover): recover worktree state'   # from THIS worktree");
  lines.push('    2. cd <orchestrator worktree>   # a checkout whose branch is NOT agent-*/worktree-agent-*',
    `    3. git merge --no-ff ${shellWord(branch)}        # or: git cherry-pick <sha>...  for selected commits`,
    '    4. re-run the phase from there',
    `  Verify with: git log --oneline ${shellWord(base || 'HEAD')}..${shellWord(branch)}`);
  return lines.join('\n');
}

/** #48: waves run only from the orchestrator's own checkout, never from the worktree of an agent. */
function orchestratorRoot(ctx: ProjectContext): Result<Judgement> {
  const root = ctx.worktreeRoot;
  const inside = git(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.exitCode !== 0 || inside.stdout !== 'true') {
    return answer(true, 'not-a-worktree', 'FATAL: execute_waves entry is not inside a git worktree (#48).');
  }
  const head = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = head.exitCode === 0 ? head.stdout : '';
  if (!AGENT_BRANCH_RE.test(branch)) return answer(false, null, '', { root });
  return answer(true, 'agent-worktree',
    `FATAL: orchestrator cwd is inside an agent worktree (branch '${branch}', root '${root}') — refusing to execute waves (#48). `
    + 'A prior isolation="worktree" dispatch drifted the cwd; re-run from the orchestrator\'s own worktree.'
    + strandedWork(root, branch), { root });
}

/** The submodule paths that `.gitmodules` names; none without the file. A file that cannot be read is a failure. */
function submodulePaths(ctx: ProjectContext): Result<string[]> {
  const root = ctx.worktreeRoot;
  if (!fs.existsSync(path.join(root, '.gitmodules'))) return good([]);
  const listed = git(root, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
  // Exit 1 with no text: no key matched.
  if (listed.exitCode === 1 && listed.stderr === '') return good([]);
  if (listed.exitCode !== 0) return fail(ERROR_REASON.INVALID_ARGUMENT, `.gitmodules could not be read: ${listed.stderr}`);
  return good(listed.stdout.split('\n').map((line) => line.slice(line.indexOf(' ') + 1)).filter((value) => value !== ''));
}

const repoPath = (p: string): string => p.replace(/^\.\//, '').replace(/\/$/, '');
const within = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}/`); // allow-handrolled-containment: compares repository-relative names from a plan and .gitmodules, to choose isolation; no file is opened
const overlaps = (a: string, b: string): boolean => within(a, b) || within(b, a);

/** True when a planned path, or the literal start of a planned glob, is in, over or equal to the submodule. */
function touches(planned: string, submodule: string): boolean {
  if (overlaps(planned, submodule)) return true;
  const glob = planned.search(/[*?[]/);
  if (glob === -1) return false;
  const prefix = planned.slice(0, glob).replace(/\/$/, '');
  return prefix !== '' && overlaps(prefix, submodule);
}

/** Whether one plan may run in a worktree of its own (#2772, #3003). */
function planIsolation(ctx: ProjectContext, id: string, plan: string, caller = ''): Result<Judgement> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  const decide = (use: boolean, reason: string | null, message: string): Result<Judgement> =>
    answer(false, reason, message, { use_worktrees: use });
  // A plan that the index does not give is not dispatched at all, with or without a worktree.
  const indexed = indexedPlan(ctx, run.value, plan);
  if (!('entry' in indexed)) {
    return answer(true, indexed.reason, `[worktree] Plan ${plan}: ${indexed.message}`, { use_worktrees: false });
  }
  const configured = setting(ctx, 'workflow.use_worktrees');
  // `caller` is the value of the execute-phase read, which the installer stamps to false for a host without
  // worktree isolation; the configuration does not hold that.
  if (configured === false || configured === 'false' || caller === 'false') return decide(false, 'use-worktrees-off', '');
  const submodules = submodulePaths(ctx);
  if (!submodules.ok) return decide(false, 'gitmodules-unreadable', `[worktree] Plan ${plan}: ${submodules.message}`);
  if (submodules.value.length === 0) return decide(true, null, '');
  // Both lists: a deletion inside a submodule touches it as much as a change does.
  const scope = [indexed.entry['files_modified'], indexed.entry['files_deleted']]
    .flatMap((list) => (Array.isArray(list) ? list.map(String) : []));
  const planned = scope.map((file) => repoPath(file.trim())).filter((file) => file !== '');
  if (planned.length === 0) {
    return decide(false, 'planned-paths-unknown',
      `[worktree] Plan ${plan}: files_modified and files_deleted both missing/unparseable — disabling worktree isolation as a safety fallback (submodule project)`);
  }
  const paths = submodules.value.map(repoPath).filter((p) => p !== '');
  const hits = planned.filter((file) => paths.some((submodule) => touches(file, submodule)));
  return hits.length === 0 ? decide(true, null, '') : decide(false, 'submodule-paths',
    `[worktree] Plan ${plan}: planned paths intersect submodule paths (${hits.join(' ')}) — disabling worktree isolation for this plan`);
}

/** #6594: a sequential executor refuses every commit on a protected branch, so it is not dispatched onto one. */
function sequentialDispatch(ctx: ProjectContext): Result<Judgement> {
  const shown = git(ctx.worktreeRoot, ['branch', '--show-current']);
  const branch = shown.exitCode === 0 ? shown.stdout : '';
  let isProtected: boolean;
  try {
    // The same answer as `git.base-branch --is-protected`: git runs in the checkout, the config is of the project, and
    // metadata that cannot be verified counts as protected (#3057).
    const status = resolveProtectedBranchStatus(resolveProjectContext(ctx.worktreeRoot, { explicit: ctx.worktreeRoot }), branch, undefined, ctx);
    isProtected = status.verified ? status.isProtected : true;
  } catch {
    // The executor's own refusal still applies.
    return answer(false, 'protection-unknown', `⚠ Could not determine whether '${branch}' is protected — the query failed. Continuing.`);
  }
  return isProtected
    ? answer(true, 'PROTECTED_SEQUENTIAL_DISPATCH',
      `PROTECTED_SEQUENTIAL_DISPATCH: '${branch}' is a protected branch and git.allow_default_branch_commits is not true; the sequential executor would refuse every commit.`,
      { branch })
    : answer(false, null, '', { branch });
}

// ─── The executor prompt file ────────────────────────────────────────────────

const PROMPT_PREFIX = 'gsd-executor-prompt';
const PROMPT_TAIL_LENGTH = 6;
const PROMPT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** The regular files of `dir` that `keep` takes, or with `any` every entry; none when the folder is not there. */
function filesIn(dir: string, keep: (name: string) => boolean, any = false): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((entry) => (any || entry.isFile()) && keep(entry.name)).map((entry) => path.join(dir, entry.name));
}

/** Removes an entry of any kind; a link is removed and its target stays. */
const removeEntry = (entry: string): void => platformRemoveSync(entry, { recursive: true, force: true });

/** What a prompt file must not be, in the order of the checks: a test of the text and the message of the stop. */
const PROMPT_FAULTS: ReadonlyArray<readonly [(text: string) => boolean, (plan: string) => string]> = [
  [(text) => text.includes('\0'), (plan) => `FATAL: the executor prompt file of plan ${plan} holds a NUL byte, which a shell variable cannot carry. Halting.`],
  [(text) => /^\n*$/.test(text), (plan) => `FATAL: executor prompt is empty for plan ${plan}.`],
  [(text) => !text.includes('<required_reading>'), (plan) => `FATAL: executor prompt for plan ${plan} is missing the required-reading contract — the template is truncated. Halting rather than spawning a generic process.`],
  [(text) => !text.includes('skipped_gitignored'), (plan) => `FATAL: executor prompt for plan ${plan} is missing the gitignored-planning skip semantics — executors without them force-stage planning artifacts (#3637). Halting.`],
  [(text) => text.includes('Inline the actual contents'), (plan) => `FATAL: executor prompt for plan ${plan} still contains its compose-time placeholder — the build-time embeds were not performed. Halting rather than dispatching instructions-about-instructions (#3637).`],
  [(text) => text.includes('${AGENT_SKILLS}'), (plan) => `FATAL: executor prompt for plan ${plan} still contains the un-substituted \${AGENT_SKILLS} marker — the role definition was not spliced in (#3637). Halting.`],
  [(text) => text.includes('${TDD_APPLICABLE'), (plan) => `FATAL: executor prompt for plan ${plan} still contains the un-substituted \${TDD_APPLICABLE marker — the TDD-applicability decision was not resolved into the prompt (#4266). Halting.`],
];

/**
 * `create` makes the empty file that the orchestrator writes a composed executor prompt into. Without it, the one
 * file of this run and plan is read, checked and removed.
 */
function executorPrompt(
  ctx: ProjectContext,
  id: string,
  plan: string,
  { create = false, clock = Date }: { create?: boolean; clock?: Clock } = {},
): Result<Judgement> {
  const checked = planId(plan);
  if (!checked.ok) return checked;
  const loaded = runContext.readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const dir = path.join(ctx.worktreeRoot, '.claude');
  const stem = `${PROMPT_PREFIX}-${id}-${planScan.planFilePart(plan)}-`;
  const tail = new RegExp(`^[A-Za-z0-9]{${PROMPT_TAIL_LENGTH}}$`);
  const own = (name: string): boolean => name.startsWith(stem) && tail.test(name.slice(stem.length));
  try {
    if (create) {
      platformEnsureDir(dir);
      for (const file of filesIn(dir, (name) => name.startsWith(`${PROMPT_PREFIX}-`))) {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat || clock.now() - stat.mtimeMs <= PROMPT_RETENTION_MS) continue;
        // A stale file of another plan that cannot be removed does not stop this one.
        try { platformRemoveSync(file, { force: true }); } catch { /* left for the next call */ }
      }
      for (const entry of filesIn(dir, own, true)) removeEntry(entry);
      const file = path.join(dir, `${stem}${crypto.randomBytes(3).toString('hex')}`);
      platformWriteSync(file, '');
      return answer(false, null, '', { prompt_file: file.replace(/\\/g, '/') });
    }
    // A folder or a link with the name of the prompt file is none: its text is never read.
    const files = filesIn(dir, own, true);
    if (files.length !== 1 || !fs.lstatSync(files[0]).isFile()) {
      for (const entry of files) removeEntry(entry);
      return answer(true, 'prompt-file-count',
        `FATAL: found no executor prompt file, or more than one, for plan ${plan}. Halting.`, { prompt: null });
    }
    const text = fs.readFileSync(files[0], 'utf-8');
    const fault = PROMPT_FAULTS.find(([holds]) => holds(text));
    // One-shot consumption: the file is removed only after its text is read and
    // checked, so a fault leaves no retryable state behind either.
    platformRemoveSync(files[0], { force: true });
    return fault === undefined
      ? answer(false, null, '', { prompt: text })
      : answer(true, 'prompt-rejected', fault[1](plan), { prompt: null });
  } catch (error) {
    return answer(true, 'prompt-unreadable',
      `FATAL: the executor prompt file of plan ${plan} could not be used: ${messageOf(error)}. Halting.`);
  }
}

// ─── Predicate hook gates ────────────────────────────────────────────────────

/** The requirement ids of the phase section of the roadmap, as `init.execute-phase` prints them; '' without. */
function requirementIds(ctx: ProjectContext, phase: string): string {
  const section = roadmapParser.getRoadmapPhaseInternal(ctx, phase)?.section;
  const line = typeof section === 'string' ? roadmapParser.extractPhaseFieldMultiline(section, 'Requirements') : null;
  const ids = (line ?? '').replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean).join(', ');
  return ids === 'TBD' ? '' : ids;
}

/**
 * The predicate gates of one capability at one point, read from the registry and evaluated, so that no caller copies
 * a predicate into a command, and it reads each phase value of the gate itself (#5290). `onError` decides what a
 * predicate that cannot be evaluated does.
 */
function hookGate(ctx: ProjectContext, id: string, point: string, cap: string): Result<Judgement> {
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  let gates: ReturnType<typeof loopResolver.resolveActiveHooksForPoint>['activeHooks'];
  try {
    gates = loopResolver.resolveActiveHooksForPoint(ctx, point, { tdd: run.value.values['tdd'] === true }).activeHooks
      .filter((hook) => hook.kind === 'gate' && hook.capId === cap);
  } catch (error) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, messageOf(error));
  }
  const predicates = gates.flatMap((hook) => {
    const predicate = (hook.check as { predicate?: unknown } | undefined)?.predicate;
    return predicate === undefined ? [] : [{ predicate, hook }];
  });
  if (predicates.length === 0) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `capability "${cap.slice(0, 80)}" has no active predicate gate at ${point}`);
  }
  const context = {
    cwd: ctx.projectRoot,
    phaseNumber: run.value.padded,
    phaseDir: run.value.phaseDir === '' ? undefined : run.value.phaseDir,
    phaseReqIds: requirementIds(ctx, String(run.value.values['phase'])),
  };
  const results = predicates.map(({ predicate, hook }) => {
    try {
      const result = predicateEvaluator.evaluatePredicate(predicate, context, buildPredicateDeps());
      return { block: result.block === true, reason: null, message: String(result.message ?? ''), blocking: hook.blocking === true };
    } catch (error) {
      return {
        block: (hook.onError ?? 'halt') !== 'skip', reason: 'predicate-error',
        message: `gate predicate evaluation failed: ${messageOf(error)}`, blocking: hook.blocking === true,
      };
    }
  });
  // The first gate that blocks is reported, else the first with something to say.
  const shown = results.find((r) => r.block) ?? results.find((r) => r.message !== '') ?? results[0];
  if (shown === undefined) return fail(ERROR_REASON.INVALID_ARGUMENT, `no predicate gate of "${cap.slice(0, 80)}" was evaluated`);
  return answer(shown.block, shown.reason, shown.message, { blocking: shown.blocking });
}

/** A file name as a shell word, like the `printf '%q'` the step file used. */
function shellEscapeWord(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : [...word].map((char) => (/[A-Za-z0-9_@%+=:,./-]/.test(char) ? char : `\\${char}`)).join('');
}

function isFile(root: string, name: string): boolean {
  try {
    return fs.statSync(path.join(root, name)).isFile();
  } catch {
    return false;
  }
}

/** The collected test files of the run, or undefined when no collection was made. */
function collectedTestFiles(run: RunOfPlan): string[] | undefined {
  const stored = run.state['test_files'];
  if (!Array.isArray(stored)) return undefined;
  return stored.filter((file): file is string => typeof file === 'string' && file !== '');
}

const MAX_MAKEFILE_BYTES = 1024 * 1024;

/** The file's text, or null when it is missing or larger than `maxBytes`. */
function readBoundedFile(file: string, maxBytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = fs.fstatSync(fd);
    if (size > maxBytes) return null;
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString('utf-8');
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The test command the regression gate runs, by the order the step file used. */
function regressionCommand(ctx: ProjectContext, run: RunOfPlan, priorFiles: string[] | undefined): string {
  const configured = setting(ctx, 'workflow.test_command');
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  const root = ctx.projectRoot;
  const makefile = isFile(root, 'Makefile') ? readBoundedFile(path.join(root, 'Makefile'), MAX_MAKEFILE_BYTES) : null;
  if (makefile !== null && /^test:/m.test(makefile)) return 'make test';
  if (isFile(root, 'Justfile') || isFile(root, 'justfile')) return 'just test';
  if (isFile(root, 'package.json')) return normalizeTestCommand.resolvePackageManagerCommand('test', ctx) || 'npm test';
  if (isFile(root, 'Cargo.toml')) return 'cargo test';
  if (isFile(root, 'go.mod')) return 'go test ./...';
  if (isFile(root, 'requirements.txt') || isFile(root, 'pyproject.toml')) {
    const files = priorFiles ?? [];
    return files.length > 0 ? `python -m pytest -q --tb=short -- ${files.map(shellEscapeWord).join(' ')}` : 'true';
  }
  return 'true';
}

/**
 * The regression gate (#7879): resolves the test command, normalizes it to a one-shot form, runs it bounded
 * by `workflow.test_gate_timeout`, and answers with the command, its exit code and a block on any non-zero.
 * Exit 124 is a timeout: the runner likely stayed in watch/dev mode.
 */
function regressionGate(ctx: ProjectContext, id: string): Result<Judgement> {
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  // The prior files are collected here, from the run record as read at gate
  // time (a `prior-verifications` call since the last `run test-files` has
  // cleared the list, and only a fresh collection re-populates it), and are
  // passed explicitly to `regressionCommand` and to the gate. An empty
  // collection means no prior-phase tests to re-run, and the gate's
  // short-circuit answers without running anything.
  // `workflow.test_gate_timeout` is owned by the gate, read from the run's
  // planning root (workstream-aware), not re-resolved here.
  const priorFiles = collectedTestFiles(run.value);
  const unsafe = priorFiles?.find(isUnsafeTestFile);
  if (unsafe !== undefined) return unsafeTestFileRefusal(unsafe);
  const command = normalizeTestCommand.normalizeTestCommand(regressionCommand(ctx, run.value, priorFiles), ctx);
  const gated = runRegressionGate({
    cwd: ctx.projectRoot,
    planningDir: planningDir(ctx),
    priorFiles,
    command,
  });
  return answer(gated.block, gated.reason, gated.message, { command: gated.command, exit_code: gated.exit_code });
}

// ─── Prior verifications ─────────────────────────────────────────────────────

/** The file names of `dir`, sorted; none when it is not a folder. */
function namesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

/**
 * #6813: the verification reports of every phase but the current one. The current phase is excluded by its resolved
 * folder, never by a pattern on its number. The collected test files are cleared first, so a list of an earlier
 * phase never reaches the regression gate, also when the lookup then fails (#4915). The regression gate collects
 * its prior files itself, from the run record at gate time, and passes them explicitly to `regressionCommand`;
 * a fresh `run test-files` after this verb is what re-populates the list.
 */
function priorVerifications(ctx: ProjectContext, id: string): Result<{ verifications: string[] }> {
  const cleared = runContext.updateRunState(ctx, id, (state) => good({ ...state, test_files: [] }));
  if (!cleared.ok) return cleared;
  const run = runOf(ctx, id);
  if (!run.ok) return run;
  if (run.value.phaseDir === '') {
    return fail(ERROR_REASON.PHASE_NOT_FOUND, `phase ${run.value.padded} does not resolve to exactly one phase directory`);
  }
  try {
    const current = fs.statSync(run.value.phaseDir);
    const phases = path.join(planningDir(ctx), 'phases');
    const names = namesIn(phases);
    const folders = [phases, ...names.filter((n) => !/^\.(removing|removed)-/.test(n)).map((n) => path.join(phases, n))];
    const verifications = folders.flatMap((folder) => {
      const stat = fs.statSync(folder, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || (stat.dev === current.dev && stat.ino === current.ino)) return [];
      return namesIn(folder)
        .filter((name) => name.endsWith('-VERIFICATION.md'))
        .map((name) => path.join(folder, name))
        .filter((file) => fs.existsSync(file))
        .map((file) => file.replace(/\\/g, '/'));
    });
    return good({ verifications });
  } catch (error) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `the earlier verification reports could not be listed: ${messageOf(error)}`);
  }
}

// ─── The start of a run ──────────────────────────────────────────────────────

/** A row of a `.continue-here` table with a `blocking` cell. */
const isBlockingRow = (line: string): boolean => line.trimStart().startsWith('|') && line.split('|').some((cell) => cell.trim() === 'blocking');

/**
 * What `init execute-phase --run` adds: the values that the workflow read in shell. A run without `--auto` also ends an
 * auto chain that an earlier session left behind; `auto_advance` is the user's own setting and stays. `--tdd` is a
 * value of the run and changes no config.
 */
function startFacts(
  ctx: ProjectContext,
  values: Readonly<Record<string, unknown>>,
  phaseDir: string | null,
): Result<Record<string, unknown>> {
  const submodules = submodulePaths(ctx);
  if (!submodules.ok) return submodules;
  const antiPatterns: string[] = [];
  let hooks: unknown[];
  try {
    hooks = loopResolver.resolveActiveHooksForPoint(ctx, 'execute:post', { tdd: values['tdd'] === true }).activeHooks;
    if (phaseDir !== null) {
      for (const name of namesIn(phaseDir).filter((n) => /^\.continue-here.*\.md$/.test(n))) {
        const file = path.join(phaseDir, name);
        if (splitLines(fs.readFileSync(file, 'utf-8')).some(isBlockingRow)) antiPatterns.push(file.replace(/\\/g, '/'));
      }
    }
  } catch (error) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `the start of the run could not be read: ${messageOf(error)}`);
  }
  const chain = setting(ctx, 'workflow._auto_chain_active');
  if (values['auto'] !== true && (chain === true || chain === 'true')) config.setConfigValue(ctx, 'workflow._auto_chain_active', false);
  const worktrees = setting(ctx, 'workflow.use_worktrees');
  const runtime = setting(ctx, 'runtime');
  return good({
    runtime: typeof runtime === 'string' && runtime !== '' ? runtime : 'claude',
    use_worktrees: !(worktrees === false || worktrees === 'false'),
    stall_detect_interval_minutes: numberSetting(ctx, 'executor.stall_detect_interval_minutes', 5),
    stall_threshold_minutes: numberSetting(ctx, 'executor.stall_threshold_minutes', 10),
    submodule_paths: submodules.value,
    context_window: numberSetting(ctx, 'context_window', 200000),
    execute_post_hooks: hooks,
    blocking_anti_pattern_files: antiPatterns,
  });
}

export = {
  startFacts,
  allSummarized,
  recordDispatch,
  waveState,
  setTestFiles,
  submodulePaths,
  planCompletion,
  planProgress,
  safeResume,
  orchestratorRoot,
  planIsolation,
  sequentialDispatch,
  executorPrompt,
  hookGate,
  regressionGate,
  priorVerifications,
};
