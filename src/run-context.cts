/**
 * Run context (ADR-7874 D1 to D4, #7877): the one owner of the argument grammar of each workflow, of the run record,
 * and of the values that a read computes. A failure is a value with a reason; the router is what calls error().
 *
 * GRAMMARS is the one table of the grammars: the parser knows no workflow. A value that a call does not give is
 * `null` in the record and is refused as `@run:<key>`. A resume command carries each flag that is not dropped, with
 * its value, the subcommand and the positionals. A flag value that a command cannot carry is left out, and the run
 * keeps it; when the rest still cannot give the same values back, the command carries only `--ws` and `--run`.
 *
 * The typed state of a workflow is data that only its verbs write, through updateRunState. Each read checks it.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-locator.cjs is an export= CommonJS module
import phaseLocator = require('./phase-locator.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: phase-id.cjs is an export= CommonJS module
import phaseId = require('./phase-id.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: capability-ledger.cjs is an export= CommonJS module
import capabilityLedger = require('./capability-ledger.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7877: worktree-safety.cjs is an export= CommonJS module
import worktreeSafety = require('./worktree-safety.cjs');
import { execGit, platformEnsureDir, platformRemoveSync, platformWriteSync } from './shell-command-projection.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import { resolveGsdHome } from './runtime-homes.cjs';
import { runtimeCommand } from './runtime-slash.cjs';
import { validateActiveWorkstreamName } from './workstream-name-policy.cjs';
import { REVIEWER_LANES, LANE_SLUG_RE, mergeReviewerLanes } from './review-lane-descriptor.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7878: the call reads loadRegistry from the module at each use
import capabilityLoader = require('./capability-loader.cjs');

const { ERROR_REASON, printableArg } = io;
const { planningDir, planningRoot, planningPaths, withConfigFileLock } = planningWorkspace;
const { resolvePhase, phaseDirectoryOptions } = phaseLocator;
const { normalizePhaseName, samePhaseReference, stripConfiguredProjectCodePrefix, isCustomPhaseId, isUnsafeFolderName } = phaseId;
const { readSmallRegularFile } = capabilityLedger;
const { parseWorktreeEntries } = worktreeSafety;

type Reason = typeof ERROR_REASON[keyof typeof ERROR_REASON];
type Result<T> = { ok: true; value: T } | { ok: false; reason: Reason; message: string };

interface Positional {
  key: string;
  /** `lines` keeps its line breaks; it needs `flagsAt: 'edges'`. */
  type: 'phase' | 'text' | 'lines';
  usage: string;
  optional?: true;
}
interface Flag {
  key: string;
  type: 'boolean' | 'value';
  default?: boolean;
  /**
   * `keep`: the resume command prints the value, and a continuation must not differ from it.
   * `drop`: the value belongs to one start. `restate`: printed, but a continuation takes it from its own call, and
   * an absent flag means "not set". A `restate` value flag needs `values` that a command can carry.
   */
  onResume: 'keep' | 'drop' | 'restate';
  /** Flags that cannot stand beside this one. */
  conflicts?: readonly string[];
  /** The permitted values of a value flag. */
  values?: readonly string[] | RegExp;
  /** The resume command quotes the value, also a value of one word. */
  quoted?: true;
  /** The flags that this flag stands for: it gives each of them, and all of them together give it. */
  implies?: readonly string[];
  /** `implies` in one direction only: the implied flags together do not give this flag. */
  oneWay?: true;
  /** A value flag that a start must give. */
  required?: true;
  /** The value can start with "-": it is data, and no command takes it as a flag. */
  dash?: true;
}
/** A first word that takes the next word as its value, in place of the positionals. */
interface Subcommand { key: string; usage: string; pattern: RegExp }
/** One field of the typed state that the verbs of a workflow keep in the record. */
interface StateField {
  /** True when the whole value is good. It comes from a file that a model can edit: check each key and each leaf. */
  check: (value: unknown) => boolean;
  onContinue: 'keep' | 'drop';
}
interface Grammar {
  positionals: readonly Positional[];
  flags: Readonly<Record<string, Flag>>;
  subcommands?: Readonly<Record<string, Subcommand>>;
  /** Flags that the workflow refuses with a text of its own. */
  refused?: Readonly<Record<string, () => string>>;
  /** `edges`: flags count only before the text and at its end. */
  flagsAt?: 'edges';
  /** The flag of the command that leads to this workflow; dropped when it is the first token. */
  entryFlag?: string;
  /** Values that a step of the workflow stores with `run set`, each with the pattern it has, if any. */
  steps: Readonly<Record<string, RegExp | null>>;
  /** The closed set of state fields. A record with another field is not usable. */
  state?: Readonly<Record<string, StateField>>;
  /** A flag that the grammar does not know is a reviewer lane flag; the slugs are stored in `reviewers`. */
  laneFlags?: true;
  /** A check across the fields of `state`, after each field is good by itself. */
  agrees?: (state: Record<string, unknown>) => string | null;
  project: 'required' | 'optional';
  /** The words of the resume command, before the positionals. */
  command: string;
}

/** Flags of each grammar. */
const COMMON_FLAGS: Readonly<Record<string, Flag>> = Object.freeze({
  '--ws': { key: 'ws', type: 'value', onResume: 'keep' },
  '--run': { key: 'run', type: 'value', onResume: 'keep' },
});

const DESCRIPTION: Positional = { key: 'description', type: 'text', usage: '<description>' };
const PHASE: Positional = { key: 'phase', type: 'phase', usage: '<phase>' };
const FORCE: Flag = { key: 'force', type: 'boolean', default: false, onResume: 'keep' };

const SWITCH = (key: string): Flag => ({ key, type: 'boolean', default: false, onResume: 'keep' });
const TASK: Positional = { key: 'task', type: 'text', usage: '<task description>', optional: true };
/** A phase, or the name of a folder or a batch: one token that is safe in a path. */
const PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ─── The typed state ─────────────────────────────────────────────────────────

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isLine = (value: unknown): boolean => typeof value === 'string' && value !== '' && !/[\0\r\n]/.test(value);
const hasOnly = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key));
const isIsoTime = (value: unknown): boolean =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const isObjectName = (value: unknown): boolean => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Why a gate of a wave failed. Each one counts. */
const WAVE_FAILURES: readonly string[] = Object.freeze(['install', 'build', 'test']);

/** `{ "<wave>": { failures, head_before_merge?, install_failed? } }`. */
function isWaves(value: unknown): boolean {
  return isPlainRecord(value) && Object.entries(value).every(([wave, entry]) =>
    /^[1-9][0-9]*$/.test(wave) && isPlainRecord(entry) && hasOnly(entry, ['failures', 'head_before_merge', 'install_failed'])
    && (entry['install_failed'] === undefined || entry['install_failed'] === true)
    && Array.isArray(entry['failures']) && entry['failures'].every((kind) => WAVE_FAILURES.includes(kind as string))
    && (entry['head_before_merge'] === undefined || isObjectName(entry['head_before_merge'])));
}

/** `{ "<plan>": { at, branch } }`. The branch is handed to git as a ref, so it is no option. */
function isDispatches(value: unknown): boolean {
  return isPlainRecord(value) && Object.entries(value).every(([plan, entry]) =>
    // The id of a plan of the nested layout is its path, `plans/<file>`.
    PHASE_RE.test(plan.replace(/^plans\//, '')) && isPlainRecord(entry) && hasOnly(entry, ['at', 'branch'])
    && isIsoTime(entry['at']) && isLine(entry['branch']) && !String(entry['branch']).startsWith('-'));
}

const isTestFiles = (value: unknown): boolean => Array.isArray(value) && value.every(isLine);

/** A path or a name of the repository: one line. */
const isPathText = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && !/[\0\r\n]/.test(value) && Buffer.byteLength(value) <= 4096;
const isPathList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isPathText);
/** True when `value` is an object with exactly the keys of `checks`, each with a good value. */
const hasShape = (value: unknown, checks: Readonly<Record<string, (leaf: unknown) => boolean>>): boolean =>
  isPlainObject(value)
  && Object.keys(value).length === Object.keys(checks).length
  && Object.entries(checks).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
/** A commit id, with or without "^", or nothing. */
const isBase = (value: unknown): boolean => typeof value === 'string' && /^([0-9a-f]{4,64}\^?)?$/.test(value);

/** The review scope of the run. The fixer commits, so a later computation gives another answer. */
const SCOPE_STATE: StateField = {
  check: (value) => hasShape(value, { source: isPathText, base: isBase, files: isPathList }),
  onContinue: 'keep',
};
/** The report path that the saved lane evidence is keyed by. A folder that became a link no longer gives it. */
const EVIDENCE_STATE: StateField = { check: isPathText, onContinue: 'keep' };
/** Where the fix loop stands, and the files of its re-review. */
const LOOP_STATE: StateField = {
  check: (value) => {
    if (!isPlainObject(value)) return false;
    // `unmoved` is there only while `review.fix-start` has not yet moved the earlier report aside.
    const { unmoved, ...step } = value;
    return (unmoved === undefined || unmoved === true) && hasShape(step, {
      iteration: (n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 3,
      waiting: (w) => w === 'review' || w === 'fix' || w === 'done',
      files: isPathList,
    });
  },
  onContinue: 'keep',
};
/** The pass of the fix loop that did not get the result of its agent, or nothing. */
const isStopped = (value: unknown): boolean => value === null || hasShape(value, {
  iteration: (n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 3,
  waiting: (w) => w === 'review' || w === 'fix',
});
const isFlag = (value: unknown): boolean => typeof value === 'boolean';
/**
 * A fix was started and its `review.fix-finish` did not end. `stopped` is the pass that did not finish, and `report`
 * says that REVIEW-FIX.md is that of the pass.
 */
const OWED_STATE: StateField = {
  check: (value) => hasShape(value, { stopped: isStopped, report: isFlag }),
  onContinue: 'keep',
};
/** What `review.fix-finish` decided. With `owed` beside it, the finish was begun and is not done. */
const FINISHED_STATE: StateField = {
  check: (value) => hasShape(value, { stopped: isStopped, report: isFlag, failed: isFlag }),
  onContinue: 'keep',
};

/** Why the fields of a fix, each good by itself, are not a state that a verb writes, or null. */
function fixDisagreement(state: Record<string, unknown>): string | null {
  const loop = state['loop'] as { waiting: string; unmoved?: boolean } | undefined;
  const owed = state['owed'] as { stopped: unknown; report: boolean } | undefined;
  const finished = state['finished'] as { stopped: unknown; report: boolean } | undefined;
  if (finished && loop && loop.waiting !== 'done') return 'its state "finished" stands beside a loop that is not done';
  if (owed && finished && (owed.report !== finished.report || !isDeepStrictEqual(owed.stopped, finished.stopped))) {
    return 'its states "owed" and "finished" differ';
  }
  if (owed && !loop && !finished) return 'its state "owed" stands without a loop or a finish';
  return loop && !loop.unmoved && !owed && !finished ? 'its state "loop" stands without an owed or a done finish' : null;
}

const RUNTIME_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

const GRAMMARS: Readonly<Record<string, Grammar>> = Object.freeze({
  'add-backlog': { positionals: [DESCRIPTION], flags: {}, entryFlag: '--backlog', steps: {}, project: 'required', command: 'capture --backlog' },
  'add-phase': { positionals: [DESCRIPTION], flags: {}, steps: {}, project: 'required', command: 'phase' },
  'insert-phase': {
    positionals: [{ key: 'after', type: 'phase', usage: '<after-phase>' }, DESCRIPTION],
    flags: { '--sibling': SWITCH('sibling') },
    entryFlag: '--insert',
    steps: {},
    project: 'required',
    command: 'phase --insert',
  },
  'edit-phase': { positionals: [PHASE], flags: { '--force': FORCE }, entryFlag: '--edit', steps: {}, project: 'required', command: 'phase --edit' },
  'remove-phase': { positionals: [PHASE], flags: {}, entryFlag: '--remove', steps: { phase_name: null }, project: 'required', command: 'phase --remove' },
  'mvp-phase': {
    positionals: [PHASE],
    flags: { '--force': FORCE, '--text': SWITCH('text') },
    steps: { user_story: null },
    project: 'required',
    command: 'mvp-phase',
  },
  quick: {
    positionals: [TASK],
    subcommands: { resume: { key: 'resume', usage: '<slug>', pattern: /^[a-z0-9][a-z0-9-]{0,59}$/ } },
    flags: {
      '--discuss': SWITCH('discuss'),
      '--research': SWITCH('research'),
      '--validate': SWITCH('validate'),
      '--full': { ...SWITCH('full'), implies: ['--discuss', '--research', '--validate'] },
      '--text': SWITCH('text'),
    },
    steps: { task_text: null, task_dir_name: PHASE_RE },
    project: 'required',
    command: 'quick',
  },
  'quick-batch': {
    positionals: [{ key: 'tasks', type: 'lines', usage: '<task list>', optional: true }],
    flags: {
      '--file': { key: 'file', type: 'value', onResume: 'keep' },
      '--jobs': { key: 'jobs', type: 'value', onResume: 'keep', values: /^(auto|[1-9][0-9]*)$/ },
      '--validate': SWITCH('validate'),
      '--research': SWITCH('research'),
      '--resume': { key: 'resume', type: 'value', onResume: 'keep', conflicts: ['--file'] },
    },
    refused: {
      '--discuss': () => `quick-batch does not support --discuss in v1 — use ${runtimeCommand(null, 'quick --discuss')} per item instead`,
      '--full': () => 'quick-batch does not support --full in v1',
    },
    flagsAt: 'edges',
    steps: { batch_id: PHASE_RE },
    project: 'required',
    command: 'quick-batch',
  },
  fast: { positionals: [TASK], flags: {}, steps: { task_text: null }, project: 'optional', command: 'fast' },
  'execute-phase': {
    positionals: [PHASE],
    flags: {
      // A run of the remaining waves and a run of the next wave are printed from one record.
      '--wave': { key: 'wave', type: 'value', onResume: 'restate', values: /^[1-9][0-9]*$/ },
      '--gaps-only': SWITCH('gaps_only'),
      '--interactive': SWITCH('interactive'),
      '--tdd': SWITCH('tdd'),
      '--cross-ai': { ...SWITCH('cross_ai'), conflicts: ['--no-cross-ai'] },
      '--no-cross-ai': SWITCH('no_cross_ai'),
      '--force-mvp-gate': { key: 'force_mvp_gate', type: 'value', onResume: 'keep', quoted: true },
      '--auto': { ...SWITCH('auto'), onResume: 'drop' },
      '--no-transition': { ...SWITCH('no_transition'), onResume: 'drop' },
    },
    steps: {},
    state: {
      // A continuation counts the failures of its own waves and collects its own test files.
      waves: { check: isWaves, onContinue: 'drop' },
      dispatches: { check: isDispatches, onContinue: 'keep' },
      test_files: { check: isTestFiles, onContinue: 'drop' },
    },
    project: 'required',
    command: 'execute-phase',
  },
  'verify-work': {
    positionals: [PHASE],
    flags: {},
    steps: {},
    state: { test_files: { check: isTestFiles, onContinue: 'drop' } },
    project: 'required',
    command: 'verify-work',
  },
  'code-review': {
    positionals: [PHASE],
    flags: {
      '--fix': SWITCH('fix'),
      '--all': { ...SWITCH('all'), implies: ['--fix'], oneWay: true },
      '--auto': { ...SWITCH('auto'), implies: ['--fix'], oneWay: true },
      '--depth': { key: 'depth', type: 'value', onResume: 'keep' },
      '--files': { key: 'files', type: 'value', onResume: 'keep', dash: true },
    },
    laneFlags: true,
    steps: {},
    state: { scope: SCOPE_STATE, evidence: EVIDENCE_STATE, loop: LOOP_STATE, owed: OWED_STATE, finished: FINISHED_STATE },
    agrees: fixDisagreement,
    project: 'required',
    command: 'code-review',
  },
  'sync-skills': {
    positionals: [],
    flags: {
      '--from': { key: 'from', type: 'value', required: true, values: RUNTIME_ID_RE, onResume: 'keep' },
      '--to': { key: 'to', type: 'value', required: true, values: RUNTIME_ID_RE, onResume: 'keep' },
      '--dry-run': { ...SWITCH('dry_run'), conflicts: ['--apply'] },
      '--apply': { ...SWITCH('apply'), conflicts: ['--dry-run'] },
    },
    entryFlag: '--sync',
    steps: {},
    project: 'optional',
    command: 'update --sync',
  },
});

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ID_RE = new RegExp(`^(${Object.keys(GRAMMARS).join('|')})-[0-9a-f]{16}$`);
/** Step values that may start with "-": a shipped block writes them only inside a longer argument. */
const DASH_VALUES: ReadonlySet<string> = new Set(['phase_name']);

/** `null`: the call did not give the value. */
type Values = Record<string, string | boolean | null>;
/** The typed state of a run, by field. A field that no verb wrote yet is absent. */
type RunState = Record<string, unknown>;

interface RunRecord {
  schema: 1;
  run: string;
  workflow: string;
  workstream: string | null;
  values: Values;
  steps: Record<string, string>;
  state?: RunState;
  phase_folder: string | null;
  started: string;
  changed: string;
}

interface LoadedRun { record: RunRecord; dir: string; file: string }
interface Clock { now(): number }

function good<T>(value: T): Result<T> {
  return { ok: true, value };
}
function fail<T = never>(reason: Reason, message: string): Result<T> {
  return { ok: false, reason, message };
}
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const toPosix = (p: string): string => p.split(path.sep).join('/');

function grammarOf(workflow: string): Grammar | null {
  return Object.hasOwn(GRAMMARS, workflow) ? GRAMMARS[workflow] : null;
}

const unknownWorkflow = (workflow: string): Result<never> => fail(
  ERROR_REASON.UNKNOWN_WORKFLOW,
  `unknown workflow "${workflow}". Known: ${Object.keys(GRAMMARS).join(', ')}`,
);

function usageOf(workflow: string, grammar: Grammar): string {
  const subcommands = Object.entries(grammar.subcommands ?? {}).map(([word, sub]) => `[${word} ${sub.usage}]`);
  const positionals = grammar.positionals.map((p) => (p.optional ? `[${p.usage}]` : p.usage));
  const flags = Object.keys(grammar.flags).map((f) => `[${f}]`);
  return `Usage: ${workflow} ${[...subcommands, ...positionals, ...flags, '[--ws <name>]', '[--run <id>]'].join(' ')}`;
}

const missingFlag = (workflow: string, grammar: Grammar, flag: Flag): Result<never> => {
  const name = Object.keys(grammar.flags).find((f) => grammar.flags[f] === flag);
  return fail(ERROR_REASON.MISSING_ARGUMENT, `${name} is missing. ${usageOf(workflow, grammar)}`);
};

const permits = (values: readonly string[] | RegExp, value: string): boolean =>
  (values instanceof RegExp ? values.test(value) : values.includes(value));

// ─── The argument text ───────────────────────────────────────────────────────

/** `at`: where `raw` starts in the tokenized text. */
interface Token { raw: string; plain: string; at: number }

const isQuote = (c: string): boolean => c === '"' || c === "'";

/**
 * The end of the quoted span that opens at `at`, or -1: a quote closes only before a space or the end. In double
 * quotes a backslash takes the next character with it, as in a shell, so `\"` does not close the span.
 */
function closingQuote(text: string, at: number): number {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === quote && (i + 1 === text.length || text[i + 1] === ' ')) return i;
  }
  return -1;
}

function unquote(word: string): string {
  const quoted = word.length >= 2 && isQuote(word[0]) && word.endsWith(word[0]);
  return quoted ? word.slice(1, -1) : word;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === ' ') { i++; continue; }
    const start = i;
    while (i < text.length && text[i] !== ' ') {
      const opens = isQuote(text[i]) && (i === start || (text[i - 1] === '=' && text.startsWith('--', start)));
      const end = opens ? closingQuote(text, i) : -1;
      i = end === -1 ? i + 1 : end + 1;
    }
    const raw = text.slice(start, i);
    tokens.push({ raw, plain: unquote(raw), at: start });
  }
  return tokens;
}

/** The text without the space around it, and without one pair of quotes around the whole of it. */
function unenclose(text: string): string {
  const trimmed = text.trim();
  const first = trimmed[0] ?? '';
  const enclosed = trimmed.length >= 2 && isQuote(first) && trimmed.indexOf(first, 1) === trimmed.length - 1;
  return enclosed ? trimmed.slice(1, -1).trim() : trimmed;
}

/** Line breaks and tabs count as spaces; one pair of quotes around the whole text is removed. */
const normalizeText = (text: string): string => unenclose(text.replace(/[\t\r\n]/g, ' '));

/** The tokens of a text that keeps its lines: no token and no quoted span crosses a line. */
function tokenizeLines(text: string): Token[] {
  return [...text.matchAll(/[^\r\n]+/g)].flatMap((line) =>
    tokenize(line[0].replace(/\t/g, ' ')).map((token) => ({ ...token, at: line.index + token.at })));
}

interface Parsed { values: Values; ws: string | null; run: string | null }

/** A token that is a flag. `flag` is null for a refused one. `length` counts the flag and its value. */
interface FlagAt { name: string; flag: Flag | null; eq: number; length: number }

function flagAt(tokens: Token[], i: number, grammar: Grammar): FlagAt | null {
  const token = tokens[i];
  const eq = token.plain.startsWith('--') ? token.plain.indexOf('=') : -1;
  const name = eq === -1 ? token.plain : token.plain.slice(0, eq);
  if (grammar.refused !== undefined && Object.hasOwn(grammar.refused, name)) return { name, flag: null, eq, length: 1 };
  const flag = Object.hasOwn(COMMON_FLAGS, name)
    ? COMMON_FLAGS[name]
    : Object.hasOwn(grammar.flags, name) ? grammar.flags[name] : undefined;
  if (flag === undefined) return null;
  // Beside free text, "--run" is the flag only before a run id; a description may say it.
  if (flag.key === 'run' && grammar.positionals.some((p) => p.type !== 'phase')) {
    const id = eq === -1 ? tokens[i + 1]?.plain : unquote(token.plain.slice(eq + 1));
    if (id === undefined || !ID_RE.test(id)) return null;
  }
  const takesNext = flag.type === 'value' && eq === -1 && i + 1 < tokens.length && !tokens[i + 1].plain.startsWith('--');
  return { name, flag, eq, length: takesNext ? 2 : 1 };
}

/** Takes the declared flags out of the tokens; what is left are the words. */
function readFlags(tokens: Token[], grammar: Grammar): Result<{ given: Values; words: Token[] }> {
  const given: Values = {};
  const words: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (i === 0 && token.raw === '--') return good({ given, words: tokens.slice(1) });
    const found = flagAt(tokens, i, grammar);
    if (found === null) { words.push(token); continue; }
    const { name, flag, eq } = found;
    if (flag === null) return fail(ERROR_REASON.INVALID_ARGUMENT, grammar.refused![name]());
    if (flag.type === 'boolean') {
      if (eq !== -1) return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} takes no value`);
      given[flag.key] = true;
      continue;
    }
    let value = eq === -1 ? undefined : unquote(token.plain.slice(eq + 1));
    if (found.length === 2) value = tokens[++i].plain;
    if (!value) return fail(ERROR_REASON.FLAG_NEEDS_VALUE, `${name} needs a value`);
    if (Object.hasOwn(given, flag.key)) return fail(ERROR_REASON.FLAG_CONFLICT, `${name} is given more than one time`);
    given[flag.key] = value;
  }
  return good({ given, words });
}

interface Split {
  given: Values;
  /** The words of a text that is one line. */
  words: Token[];
  /** The text of a `flagsAt: 'edges'` grammar, with its lines. */
  lines: string;
  /** The text stands after "--": no word of it is a flag or a subcommand. */
  literal: boolean;
  total: number;
}

function splitWords(text: string, grammar: Grammar): Result<Split> {
  const tokens = tokenize(normalizeText(text));
  const total = tokens.length;
  if (grammar.entryFlag !== undefined && tokens[0]?.plain === grammar.entryFlag) tokens.shift();
  const flags = readFlags(tokens, grammar);
  return flags.ok ? good({ ...flags.value, lines: '', literal: tokens[0]?.raw === '--', total }) : flags;
}

/** `flagsAt: 'edges'`: flags count before the text and at its end. The text between keeps its lines. */
function splitEdges(text: string, grammar: Grammar): Result<Split> {
  const body = unenclose(text);
  const tokens = tokenizeLines(body);
  let start = 0;
  let literal = false;
  while (start < tokens.length) {
    if (tokens[start].raw === '--') { literal = true; start++; break; }
    const found = flagAt(tokens, start, grammar);
    if (found === null) break;
    start += found.length;
  }
  const lead = tokens.slice(0, literal ? start - 1 : start);
  // The longest end of the tokens that is flags and their values only.
  let end = tokens.length;
  if (!literal) {
    const onlyFlags = new Set([tokens.length]);
    for (let i = tokens.length - 1; i >= start; i--) {
      const found = flagAt(tokens, i, grammar);
      if (found !== null && onlyFlags.has(i + found.length)) {
        onlyFlags.add(i);
        end = i;
      }
    }
  }
  const flags = readFlags([...lead, ...tokens.slice(end)], grammar);
  if (!flags.ok) return flags;
  const lines = start < end ? body.slice(tokens[start].at, tokens[end - 1].at + tokens[end - 1].raw.length) : '';
  return good({ given: flags.value.given, words: [], lines, literal, total: tokens.length });
}

/** The values of the grammar flags that a call gives, checked, with the flags that they imply. */
function flagValues(grammar: Grammar, given: Values): Result<Values> {
  const values: Values = {};
  for (const [name, flag] of Object.entries(grammar.flags)) {
    if (!Object.hasOwn(given, flag.key)) continue;
    const value = given[flag.key];
    const other = flag.conflicts?.find((f) => Object.hasOwn(given, grammar.flags[f].key));
    if (other !== undefined) return fail(ERROR_REASON.FLAG_CONFLICT, `${name} and ${other} cannot be given together`);
    if (typeof value === 'string') {
      const checked = textValue(name, value, flag.dash === true);
      if (!checked.ok) return checked;
      if (flag.values !== undefined && !permits(flag.values, value)) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} does not take "${value.slice(0, 80)}"`);
      }
    }
    values[flag.key] = value;
  }
  for (const flag of Object.values(grammar.flags)) {
    if (flag.implies === undefined) continue;
    const implied = flag.implies.map((name) => grammar.flags[name].key);
    if (values[flag.key] !== true && (flag.oneWay || !implied.every((key) => values[key] === true))) continue;
    for (const key of [flag.key, ...implied]) values[key] = true;
  }
  // A switch that excludes another switch says that the other one is off.
  for (const flag of Object.values(grammar.flags)) {
    if (flag.type !== 'boolean' || values[flag.key] !== true) continue;
    for (const name of flag.conflicts ?? []) values[grammar.flags[name].key] = false;
  }
  return good(values);
}

interface Lane { slug: string; flags: readonly string[] }

const lanesOf = (lanes: ReadonlyArray<{ slug?: unknown; flags?: unknown }>): Lane[] => lanes.map((lane) => ({
  slug: String(lane.slug),
  flags: (Array.isArray(lane.flags) ? lane.flags : [])
    .filter((f): f is string => typeof f === 'string' && /^--[a-z0-9][a-z0-9-]*$/.test(f)),
}));

/** The reviewer lanes, first party and installed overlay. `whole` is false when the overlay cannot be read. */
function laneRoster(cwd: string): { lanes: Lane[]; whole: boolean } {
  try {
    const registry = capabilityLoader.loadRegistry({ includeInstalled: true, cwd });
    return { lanes: lanesOf(mergeReviewerLanes(REVIEWER_LANES, registry)), whole: true };
  } catch {
    return { lanes: lanesOf(REVIEWER_LANES), whole: false };
  }
}

/**
 * The words that are not lane flags, and the slugs of the lanes that the others name, in roster order. A flag of a
 * shipped lane needs no registry; the registry is read one time, at the first other flag.
 */
function takeLaneFlags(words: Token[], cwd: string, unknown: (word: string, more: string) => Result<never>):
Result<{ words: Token[]; reviewers: string | null }> {
  const shipped = lanesOf(REVIEWER_LANES);
  let roster: { lanes: Lane[]; whole: boolean } | null = null;
  const chosen = new Set<string>();
  const rest: Token[] = [];
  for (const word of words) {
    if (!word.plain.startsWith('--')) { rest.push(word); continue; }
    let lane = shipped.find((l) => l.flags.includes(word.plain));
    if (lane === undefined) {
      roster ??= laneRoster(cwd);
      lane = roster.lanes.find((l) => l.flags.includes(word.plain));
      if (lane === undefined) {
        const flags = roster.lanes.flatMap((l) => l.flags).join(', ');
        const partial = roster.whole ? '' : ' The reviewer roster cannot be read, so the lanes of installed capabilities are unknown.';
        return unknown(word.plain.slice(0, 80), ` Reviewer lane flags: ${flags}.${partial}`);
      }
    }
    chosen.add(lane.slug);
  }
  const order = (roster?.lanes ?? shipped).map((l) => l.slug).filter((slug) => chosen.has(slug));
  return good({ words: rest, reviewers: order.length === 0 ? null : order.join(',') });
}

function textValue(name: string, value: string, dash = DASH_VALUES.has(name)): Result<string> {
  if (value.startsWith('-') && !dash) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} cannot start with "-": "${value.slice(0, 80)}"`);
  }
  if (Buffer.byteLength(value) > MAX_TEXT_BYTES) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} is longer than ${MAX_TEXT_BYTES} bytes`);
  }
  return good(value);
}

/**
 * The given values of one argument text. A missing positional is an error only without `--run`: with it, the run
 * keeps the stored value.
 */
function parseArguments(workflow: string, text: string, cwd: string = process.cwd()): Result<Parsed> {
  const grammar = grammarOf(workflow);
  if (grammar === null) return unknownWorkflow(workflow);
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `the arguments are longer than ${MAX_TEXT_BYTES} bytes`);
  }
  const split = grammar.flagsAt === 'edges' ? splitEdges(text, grammar) : splitWords(text, grammar);
  if (!split.ok) return split;
  const { given, lines, literal, total } = split.value;
  let words = split.value.words;

  const run = typeof given['run'] === 'string' ? given['run'] : null;
  const ws = typeof given['ws'] === 'string' ? given['ws'] : null;
  if (ws !== null && !validateActiveWorkstreamName(ws).ok) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `invalid workstream name: "${ws}"`);
  }
  const flags = flagValues(grammar, given);
  if (!flags.ok) return flags;
  const values = flags.value;

  const unknownFlag = (word: string, more = ''): Result<never> => fail(
    ERROR_REASON.UNKNOWN_FLAG,
    `unknown flag ${word}. ${usageOf(workflow, grammar)}${more}`,
  );
  if (grammar.laneFlags && !literal) {
    const lanes = takeLaneFlags(words, cwd, unknownFlag);
    if (!lanes.ok) return lanes;
    words = lanes.value.words;
    if (lanes.value.reviewers !== null) values['reviewers'] = lanes.value.reviewers;
  }
  for (const flag of Object.values(grammar.flags)) {
    if (flag.required && run === null && values[flag.key] === undefined) return missingFlag(workflow, grammar, flag);
  }
  let at = 0;
  let positionals = grammar.positionals;
  const first = literal ? undefined : words[0]?.plain;
  if (first !== undefined && grammar.subcommands !== undefined && Object.hasOwn(grammar.subcommands, first)) {
    const sub = grammar.subcommands[first];
    const word = words[1]?.plain;
    if (word === undefined) {
      return fail(ERROR_REASON.MISSING_ARGUMENT, `${sub.usage} is missing. ${usageOf(workflow, grammar)}`);
    }
    if (!sub.pattern.test(word)) {
      return fail(ERROR_REASON.INVALID_ARGUMENT, `not a ${sub.usage}: "${word.slice(0, 80)}". ${usageOf(workflow, grammar)}`);
    }
    values[sub.key] = word;
    at = 2;
    positionals = [];
  }
  for (const positional of positionals) {
    if (positional.type === 'lines') {
      if (!literal && lines.startsWith('--')) return unknownFlag(lines.split(/\s/, 1)[0]);
      if (lines !== '') {
        const checked = textValue(positional.usage, lines, true);
        if (!checked.ok) return checked;
        values[positional.key] = checked.value;
        continue;
      }
    } else if (positional.type === 'phase') {
      if (words[at]?.plain.toLowerCase() === 'phase') at++;
      const word = words[at];
      if (word !== undefined) {
        if (word.plain.startsWith('--')) return unknownFlag(word.plain);
        if (!PHASE_RE.test(word.plain)) {
          return fail(ERROR_REASON.INVALID_ARGUMENT, `not a phase: "${word.plain}". ${usageOf(workflow, grammar)}`);
        }
        values[positional.key] = word.plain;
        at++;
        continue;
      }
    } else {
      const rest = words.slice(at);
      // A text that is one quoted span beside a flag or a phase loses that pair, as a quoted whole text does.
      const alone = rest.length === 1 && total > 1 ? rest[0].plain : rest.map((w) => w.raw).join(' ');
      const joined = alone.replace(/ {2,}/g, ' ').trim();
      at = words.length;
      if (joined !== '') {
        const checked = textValue(positional.usage, joined);
        if (!checked.ok) return checked;
        values[positional.key] = checked.value;
        continue;
      }
    }
    if (run === null && !positional.optional) {
      return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(workflow, grammar)}`);
    }
  }
  const extra = words[at];
  if (extra !== undefined) {
    if (extra.plain.startsWith('--')) return unknownFlag(extra.plain);
    return fail(ERROR_REASON.UNEXPECTED_ARGUMENT, `unexpected argument "${extra.plain}". ${usageOf(workflow, grammar)}`);
  }
  return good({ values, ws, run });
}

// ─── The record ──────────────────────────────────────────────────────────────

/** One folder that can hold records: the runs folder of a planning directory, and its workstream. */
interface RunsFolder { dir: string; ws: string | null }

function workstreamFolders(planning: string): RunsFolder[] {
  const folders: RunsFolder[] = [{ dir: path.join(planning, 'runs'), ws: null }];
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(planning, 'workstreams'));
  } catch { /* no workstreams */ }
  for (const name of names.sort()) {
    if (validateActiveWorkstreamName(name).ok) folders.push({ dir: path.join(planning, 'workstreams', name, 'runs'), ws: name });
  }
  return folders;
}

const homeRunsFolder = (): RunsFolder => ({ dir: path.join(resolveGsdHome(), '.gsd', 'runs'), ws: null });

/** ADR-7874 D4: this checkout, then the other checkouts of the repository, then the home folder. */
function* lookupFolders(ctx: ProjectContext): Generator<RunsFolder> {
  const planning = planningDir(ctx, null);
  yield* workstreamFolders(planning);
  if (ctx.gitCommonDir !== null) {
    const listed = execGit(['worktree', 'list', '--porcelain'], { cwd: ctx.worktreeRoot });
    if (listed.exitCode === 0) {
      const relative = path.relative(ctx.worktreeRoot, planning);
      for (const { path: checkout } of parseWorktreeEntries(listed.stdout)) {
        const other = path.resolve(checkout, relative);
        if (other !== planning) yield* workstreamFolders(other);
      }
    }
  }
  yield homeRunsFolder();
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

const unusable = (file: string, why: string): Result<never> => fail(
  ERROR_REASON.RUN_UNUSABLE,
  // `why` can quote the text of the record.
  `the run record ${file} cannot be used: ${printableArg(why)}`,
);

/** The names in `dir` that git tracks, or null when git cannot say. A tracked record is content of the repository. */
function trackedNames(dir: string): Set<string> | null {
  const result = execGit(['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', 'ls-files', '--', '.'], {
    cwd: fs.realpathSync(dir),
    env: { LC_ALL: 'C' },
  });
  if (result.exitCode === 0) return new Set(result.stdout.split('\n').filter(Boolean));
  if (result.exitCode === 127 || /not a git repository/i.test(result.stderr)) return new Set();
  return null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): boolean =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const isText = (value: unknown, name = 'value'): boolean => typeof value === 'string' && value !== '' && textValue(name, value).ok;

/** Why `state` is not the state of a run of this grammar, or null. A record without state is valid. */
function stateFault(grammar: Grammar, state: unknown): string | null {
  if (state === undefined) return null;
  if (!isPlainObject(state)) return 'its state is not an object';
  const fields = grammar.state ?? {};
  const bad = Object.keys(state).find((key) => !Object.hasOwn(fields, key) || !fields[key].check(state[key]));
  return bad === undefined ? grammar.agrees?.(state) ?? null : `its state "${bad.slice(0, 80)}" is not valid`;
}

/** Why `raw` is not the record of `id` in the folder of `ws`, or null when it is. */
function recordFault(raw: unknown, id: string, ws: string | null): string | null {
  if (!isPlainObject(raw) || raw['schema'] !== 1) return 'its schema is not known';
  const workflow = raw['workflow'];
  const grammar = typeof workflow === 'string' ? grammarOf(workflow) : null;
  // The whole workflow part of the id: an id of quick-batch also starts with "quick-".
  if (grammar === null || raw['run'] !== id || id.slice(0, id.lastIndexOf('-')) !== workflow) return 'it names another run';
  if (raw['workstream'] !== ws) return 'it names another workstream';
  const { values, steps } = raw;
  if (!isPlainObject(values) || !isPlainObject(steps)) return 'it holds no values';
  const flags = Object.values(grammar.flags);
  const subcommands = Object.values(grammar.subcommands ?? {});
  const keys = new Set([...grammar.positionals, ...flags, ...subcommands].map((entry) => entry.key));
  if (grammar.laneFlags) {
    keys.add('reviewers');
    const reviewers = values['reviewers'];
    const slugs = typeof reviewers === 'string' && reviewers.split(',').every((slug) => LANE_SLUG_RE.test(slug));
    if (reviewers !== null && !slugs) return 'its value "reviewers" is not valid';
  }
  if (Object.keys(values).some((key) => !keys.has(key))) return 'it holds a value that the workflow does not take';
  const oneLine = (value: unknown): value is string => isText(value) && !/[\t\r\n]/.test(value as string);
  for (const positional of grammar.positionals) {
    const value = values[positional.key];
    if (value === null && positional.optional) continue;
    const fits = positional.type === 'lines'
      ? typeof value === 'string' && value !== '' && textValue(positional.key, value, true).ok
      : oneLine(value) && (positional.type !== 'phase' || PHASE_RE.test(value));
    if (!fits) return `its value "${positional.key}" is not valid`;
  }
  for (const flag of flags) {
    const value = values[flag.key];
    const fits = flag.type === 'boolean'
      ? typeof value === 'boolean'
      : (value === null && !flag.required) || ((flag.dash
        ? typeof value === 'string' && !/[\t\r\n]/.test(value) && textValue(flag.key, value, true).ok
        : oneLine(value)) && (flag.values === undefined || permits(flag.values, value as string)));
    if (!fits) return `its value "${flag.key}" is not valid`;
  }
  for (const sub of subcommands) {
    const value = values[sub.key];
    if (value !== null && !(typeof value === 'string' && sub.pattern.test(value))) return `its value "${sub.key}" is not valid`;
  }
  const stepFits = ([key, value]: [string, unknown]): boolean =>
    Object.hasOwn(grammar.steps, key) && isText(value, key) && (grammar.steps[key]?.test(value as string) ?? true);
  if (!Object.entries(steps).every(stepFits)) return 'a step value is not valid';
  const state = stateFault(grammar, raw['state']);
  if (state !== null) return state;
  const folder = raw['phase_folder'];
  if (folder !== null && !(typeof folder === 'string' && folder !== '' && folder !== '.' && folder !== '..' && !/[/\\]/.test(folder))) {
    return 'its phase folder is not a folder name';
  }
  return isTime(raw['started']) && isTime(raw['changed']) ? null : 'its times are not valid';
}

/** The record `id` of one folder: null when the folder does not hold it. */
function loadRecord(folder: RunsFolder, id: string, tracked?: Set<string> | null): Result<LoadedRun> | null {
  const file = path.join(folder.dir, `${id}.json`);
  try {
    const dirStat = lstatOrNull(folder.dir);
    if (dirStat === null) return null;
    if (dirStat.isSymbolicLink()) return fs.existsSync(file) ? unusable(file, 'its folder is a link') : null;
    const stat = lstatOrNull(file);
    if (stat === null) return null;
    if (!stat.isFile()) return unusable(file, 'it is not a regular file');
    // Some disks open a name in another letter case. Only the listed name counts, as for the tracked check.
    if (!fs.readdirSync(folder.dir).includes(`${id}.json`)) return null;
    const names = tracked === undefined ? trackedNames(folder.dir) : tracked;
    if (names === null) return unusable(file, 'git cannot say if it tracks the file');
    if (names.has(`${id}.json`)) return unusable(file, 'git tracks it');
    const text = readSmallRegularFile(file, MAX_RECORD_BYTES);
    if (text === null) return null;
    const raw: unknown = JSON.parse(text);
    const fault = recordFault(raw, id, folder.ws);
    return fault === null ? good({ record: raw as RunRecord, dir: folder.dir, file }) : unusable(file, fault);
  } catch (error) {
    return unusable(file, messageOf(error));
  }
}

const notFound = (id: string): Result<never> => fail(ERROR_REASON.RUN_NOT_FOUND, `no run record for "${id.slice(0, 80)}"`);

function readRun(ctx: ProjectContext, id: string): Result<LoadedRun> {
  requireProjectContext(ctx, 'readRun');
  if (!ID_RE.test(id)) return notFound(id);
  for (const folder of lookupFolders(ctx)) {
    const loaded = loadRecord(folder, id);
    if (loaded !== null) return loaded;
  }
  return notFound(id);
}

/** Each usable record of the given folders, the newest change first. */
function usableRuns(folders: Iterable<RunsFolder>): LoadedRun[] {
  const runs = new Map<string, LoadedRun>();
  for (const folder of folders) {
    let names: string[] = [];
    let tracked: Set<string> | null = null;
    try {
      if (!lstatOrNull(folder.dir)?.isDirectory()) continue;
      names = fs.readdirSync(folder.dir);
      tracked = trackedNames(folder.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, -'.json'.length);
      if (!name.endsWith('.json') || !ID_RE.test(id) || runs.has(id)) continue;
      const loaded = loadRecord(folder, id, tracked);
      if (loaded?.ok) runs.set(id, loaded.value);
    }
  }
  return [...runs.values()].sort((a, b) => b.record.changed.localeCompare(a.record.changed) || a.record.run.localeCompare(b.record.run));
}

/** Runs `fn` under the folder lock of the folder that holds the records. */
function locked<T>(dir: string, fn: () => Result<T>): Result<T> {
  try {
    return withConfigFileLock(path.join(dir, 'record'), fn);
  } catch (error) {
    return fail(ERROR_REASON.LOCK_UNAVAILABLE, messageOf(error));
  }
}

const recordText = (record: RunRecord): string => `${JSON.stringify(record, null, 2)}\n`;

function writeRecord(file: string, record: RunRecord): void {
  // Atomic only: a reader without the lock must never see a part of a record.
  platformWriteSync(file, recordText(record), { atomic: true });
}

/** Reads the record again under its lock, applies `change`, and replaces the file in one step. */
function updateRecord(loaded: LoadedRun, change: (record: RunRecord) => Result<RunRecord>): Result<RunRecord> {
  const folder: RunsFolder = { dir: loaded.dir, ws: loaded.record.workstream };
  return locked(loaded.dir, () => {
    const current = loadRecord(folder, loaded.record.run);
    if (current === null) return notFound(loaded.record.run);
    if (!current.ok) return current;
    try {
      const next = change(current.value.record);
      if (!next.ok) return next;
      // A larger record could not be read again.
      if (Buffer.byteLength(recordText(next.value)) > MAX_RECORD_BYTES) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `the run record would be longer than ${MAX_RECORD_BYTES} bytes`);
      }
      writeRecord(loaded.file, next.value);
      return next;
    } catch (error) {
      return unusable(loaded.file, messageOf(error));
    }
  });
}

// ─── Derived values ──────────────────────────────────────────────────────────

/** resolvePhase reads the workstream of the environment, so it is set for the one call. */
function resolveOfRun(ctx: ProjectContext, ws: string | null, phase: string): ReturnType<typeof resolvePhase> {
  const before = process.env['GSD_WORKSTREAM'];
  if (ws === null) delete process.env['GSD_WORKSTREAM'];
  else process.env['GSD_WORKSTREAM'] = ws;
  try {
    // #7976: checkedPhaseDir checks the folder, so the refusal comes back as a result of the run.
    return resolvePhase(ctx, phase, { callerChecksFolder: true });
  } finally {
    if (before === undefined) delete process.env['GSD_WORKSTREAM'];
    else process.env['GSD_WORKSTREAM'] = before;
  }
}

/** The folder of the phase, or null. */
function phaseDirectory(ctx: ProjectContext, ws: string | null, phase: string): string | null {
  const resolution = resolveOfRun(ctx, ws, phase);
  const directory = resolution.status === 'directory' ? (resolution.phase as { directory?: string } | null)?.directory : undefined;
  return directory === undefined ? null : path.resolve(ctx.projectRoot, directory);
}

function phaseOf(record: RunRecord): string {
  const key = grammarOf(record.workflow)?.positionals.find((p) => p.type === 'phase')?.key;
  return key === undefined ? '' : String(record.values[key]);
}

/** The phase folder of the run, checked: a safe name, and the same folder that the first read found. */
function checkedPhaseDir(ctx: ProjectContext, record: RunRecord): Result<{ dir: string; folder: string | null }> {
  const phase = phaseOf(record);
  let found: string | null;
  try {
    found = phase === '' ? null : phaseDirectory(ctx, record.workstream, phase);
  } catch (error) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, printableArg(messageOf(error)));
  }
  if (found === null) return good({ dir: '', folder: record.phase_folder });
  const folder = path.basename(found);
  // #7976: the folders that contain the phase folder, such as an archive, go into the path too.
  const unsafe = path.relative(planningRoot(ctx), found).split(path.sep).find(isUnsafeFolderName);
  if (unsafe !== undefined) {
    return fail(ERROR_REASON.UNSAFE_PHASE_FOLDER, `the phase folder "${printableArg(unsafe)}" holds a character that a command cannot carry. Rename it.`);
  }
  if (record.phase_folder !== null && record.phase_folder !== folder) {
    return fail(ERROR_REASON.PHASE_MOVED, `phase ${phase} was in "${printableArg(record.phase_folder)}" and is now in "${printableArg(folder)}". Start a new run.`);
  }
  return good({ dir: toPosix(found), folder });
}

/** A flag value that a printed command cannot carry: it could end a quote, start a command or add a line. */
const UNCARRIABLE_RE = /["`\t\r\n]|\$\(/;

/**
 * The words of the resume command. A value that they cannot carry is left out: the run keeps it. `added` names the
 * flags that the caller asks for, which are printed also when a resume drops them.
 */
function resumeArguments(record: RunRecord, cwd: string, added: ReadonlySet<string> = new Set()): string {
  const grammar = grammarOf(record.workflow) as Grammar;
  const reviewers = record.values['reviewers'];
  const roster = typeof reviewers === 'string' ? laneRoster(cwd).lanes : [];
  const laneFlags = typeof reviewers === 'string'
    ? reviewers.split(',').flatMap((slug) => roster.find((l) => l.slug === slug)?.flags.slice(0, 1) ?? [])
    : [];
  const left = new Set<string>();
  const flags = Object.entries(grammar.flags).flatMap(([name, flag]) => {
    const value = record.values[flag.key];
    if (flag.onResume === 'drop' && !added.has(flag.key)) {
      left.add(flag.key);
      return [];
    }
    if (typeof value === 'string') {
      if (!UNCARRIABLE_RE.test(value)) {
        const word = flag.quoted || value.includes(' ') ? `"${value}"` : value;
        return value.startsWith('-') ? [`${name}=${word}`] : [name, word];
      }
      left.add(flag.key);
      return [];
    }
    return value === true ? [name] : [];
  });
  const subcommand = Object.entries(grammar.subcommands ?? {}).flatMap(([word, sub]) => {
    const value = record.values[sub.key];
    return typeof value === 'string' ? [word, value] : [];
  });
  const positionals = grammar.positionals.map((p) => record.values[p.key]).filter((v): v is string => typeof v === 'string');
  const ws = record.workstream === null ? [] : ['--ws', record.workstream];
  const words = [...subcommand, ...positionals, ...flags, ...laneFlags, ...ws, '--run', record.run].join(' ');
  const again = parseArguments(record.workflow, words, cwd);
  // A command is one line, and it must give back exactly each value of the record that it carries.
  const carried = !/[\t\r\n]/.test(words)
    && again.ok
    && again.value.ws === record.workstream
    && again.value.run === record.run
    && Object.entries(record.values).every(([key, value]) => again.value.values[key] === value
      || (again.value.values[key] === undefined && (value === false || value === null || left.has(key))));
  return carried ? words : [...ws, '--run', record.run].join(' ');
}

/** The project code that the workstream `ws` configures, or null. */
function projectCodeOf(ctx: ProjectContext, ws: string | null): string | null {
  return phaseDirectoryOptions(ctx, undefined, '', ws).projectCode;
}

/**
 * The phase of the run, zero-padded as `init` pads it: from the number of its folder, so `3a` of the folder `03A-x`
 * is `03A` (#7878). Without a folder, from the typed value. A custom id stays whole.
 */
function paddedPhase(ctx: ProjectContext, record: RunRecord): string {
  const phase = phaseOf(record);
  if (phase === '') return '';
  const body = stripConfiguredProjectCodePrefix(phase, projectCodeOf(ctx, record.workstream));
  if (isCustomPhaseId(body)) return body;
  const resolution = resolveOfRun(ctx, record.workstream, phase);
  return normalizePhaseName((resolution.status === 'directory' ? phaseNumberOf(resolution) : undefined) ?? body);
}

/** The phase number that a resolution gives. */
const phaseNumberOf = (resolution: { phase?: unknown }): string | undefined =>
  (resolution.phase as { phase_number?: string } | null | undefined)?.phase_number;

/**
 * The phase part of a file name of the phase: the `padded_phase` of `init`, from the same number (#7878). Empty where
 * `init` gives none. `phase_padded` names the phase in ROADMAP.md, and the two differ for a custom id.
 */
function phaseFilePrefix(ctx: ProjectContext, record: RunRecord): string {
  const phase = phaseOf(record);
  if (phase === '') return '';
  const number = phaseNumberOf(resolveOfRun(ctx, record.workstream, phase));
  return number ? normalizePhaseName(number) : '';
}

function resumeLine(ctx: ProjectContext, record: RunRecord, added?: ReadonlySet<string>): string {
  const [name, ...rest] = (grammarOf(record.workflow) as Grammar).command.split(' ') as [string, ...string[]];
  return [runtimeCommand(ctx.projectRoot, name), ...rest, resumeArguments(record, ctx.projectRoot, added)].join(' ');
}

const DERIVED: Readonly<Record<string, (ctx: ProjectContext, record: RunRecord) => string>> = Object.freeze({
  planning_root: (ctx, record) => toPosix(planningDir(ctx, record.workstream)),
  roadmap_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).roadmap),
  state_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).state),
  requirements_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).requirements),
  phase_padded: paddedPhase,
  phase_file_prefix: phaseFilePrefix,
  workstream_args: (_ctx, record) => (record.workstream === null ? '' : ` --ws ${record.workstream}`),
  resume_command: resumeLine,
});

/**
 * One value of a run: stored, or computed now and never stored. The first read that finds the phase folder keeps
 * its name in the record.
 */
function valueOf(ctx: ProjectContext, loaded: LoadedRun, key: string): Result<string | boolean> {
  const { record } = loaded;
  if (Object.hasOwn(record.values, key)) {
    const value = record.values[key];
    // Refused, so that no call gets an empty argument in its place.
    return value === null ? fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${record.run} was given no "${key}"`) : good(value);
  }
  if (Object.hasOwn(record.steps, key)) return good(record.steps[key]);
  if (Object.hasOwn(DERIVED, key)) return good((DERIVED[key])(ctx, record));
  if (key !== 'phase_dir') return fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${record.run} has no value "${key}"`);
  const checked = checkedPhaseDir(ctx, record);
  if (!checked.ok) return checked;
  if (checked.value.folder !== record.phase_folder) {
    const written = updateRecord(loaded, (current) => good({ ...current, phase_folder: checked.value.folder }));
    if (!written.ok) return written;
    record.phase_folder = checked.value.folder;
  }
  return good(checked.value.dir);
}

function allValues(ctx: ProjectContext, loaded: LoadedRun): Result<{ values: Values; derived: Record<string, string> }> {
  const derived: Record<string, string> = {};
  for (const key of [...Object.keys(DERIVED), 'phase_dir']) {
    const value = valueOf(ctx, loaded, key);
    if (!value.ok) return value;
    derived[key] = String(value.value);
  }
  return good({ values: { ...loaded.record.values, ...loaded.record.steps }, derived });
}

function summary(loaded: LoadedRun): { run: string; workflow: string; workstream: string | null } {
  const { run, workflow, workstream } = loaded.record;
  return { run, workflow, workstream };
}

function runValue(ctx: ProjectContext, id: string, key?: string): Result<unknown> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  if (key !== undefined) return valueOf(ctx, loaded.value, key);
  const all = allValues(ctx, loaded.value);
  return all.ok ? good({ ...summary(loaded.value), ...all.value }) : all;
}

/** `@run:<key>` in each typed argument, in one pass: a replaced value is not read again. */
function substituteRunRefs(ctx: ProjectContext, loaded: LoadedRun, args: readonly string[]): Result<string[]> {
  let failure: Result<never> | null = null;
  const replaced = args.map((arg) => arg.replace(/@run:([a-z_]+)/g, (match, key: string) => {
    let value = valueOf(ctx, loaded, key);
    // An empty prefix would make `-REVIEW.md` of a file name, an argument that reads as a flag (#7878).
    if (key === 'phase_file_prefix' && value.ok && value.value === '') {
      value = fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${loaded.record.run} has no value "${key}"`);
    }
    if (value.ok) return String(value.value);
    failure ??= value;
    return match;
  }));
  return failure ?? good(replaced);
}

// ─── Verbs ───────────────────────────────────────────────────────────────────

interface StartInput {
  workflow: string;
  text: string;
  /** The workstream that the caller passed as the global `--ws`. */
  ws?: string | null;
  /** The workstream that the environment or the stored pointer names. */
  activeWs?: string | null;
  clock?: Clock;
}

interface Started {
  run: string;
  workflow: string;
  workstream: string | null;
  values: Values;
  derived: Record<string, string>;
  resumed: boolean;
  notices: string[];
}

/** The stored value of a flag that the call does not give. */
const unset = (flag: Flag): boolean | null => (flag.type === 'value' ? null : flag.default ?? false);

/** Why the given arguments are not those of the run, or null. */
function resumeConflict(record: RunRecord, workflow: string, parsed: Parsed, ws: string | null, code: string | null): string | null {
  if (record.workflow !== workflow) return `it is a run of ${record.workflow}`;
  if (ws !== null && ws !== record.workstream) return 'the workstream differs';
  const grammar = grammarOf(workflow) as Grammar;
  for (const [key, value] of Object.entries(parsed.values)) {
    const positional = grammar.positionals.find((p) => p.key === key);
    const stored = record.values[key];
    const same = positional?.type === 'phase' ? samePhaseReference(String(value), String(stored), code) : value === stored;
    const kept = !Object.values(grammar.flags).some((f) => f.key === key && f.onResume !== 'keep');
    if (kept && !same) return `"${key}" differs`;
  }
  return null;
}

function continueRun(ctx: ProjectContext, loaded: LoadedRun, input: StartInput, parsed: Parsed, clock: Clock): Result<Started> {
  const code = projectCodeOf(ctx, loaded.record.workstream);
  const conflict = resumeConflict(loaded.record, input.workflow, parsed, parsed.ws ?? input.ws ?? null, code);
  if (conflict !== null) {
    return fail(ERROR_REASON.RESUME_CONFLICT, `the run ${loaded.record.run} cannot continue: ${conflict}`);
  }
  const grammar = grammarOf(input.workflow) as Grammar;
  const touched = updateRecord(loaded, (current) => {
    const values = { ...current.values };
    for (const flag of Object.values(grammar.flags)) {
      if (flag.onResume !== 'keep') values[flag.key] = parsed.values[flag.key] ?? unset(flag);
    }
    // The record is checked, so each field of its state is one of the grammar.
    const state = current.state === undefined ? undefined : Object.fromEntries(
      Object.entries(current.state).filter(([field]) => grammar.state?.[field]?.onContinue === 'keep'),
    );
    return good({ ...current, values, ...(state === undefined ? {} : { state }), changed: new Date(clock.now()).toISOString() });
  });
  if (!touched.ok) return touched;
  const next = { ...loaded, record: touched.value };
  const all = allValues(ctx, next);
  return all.ok
    ? good({ ...summary(next), values: all.value.values, derived: all.value.derived, resumed: true, notices: [] })
    : all;
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The folder that a new run of this context writes to. `named` is the workstream that the call itself names. */
function newRunFolder(ctx: ProjectContext, grammar: Grammar, ws: string | null, named: string | null): Result<RunsFolder> {
  if (!isDirectory(planningRoot(ctx))) {
    if (grammar.project === 'optional') {
      return named === null ? good(homeRunsFolder()) : fail(ERROR_REASON.INVALID_ARGUMENT, `no workstream "${named}"`);
    }
    return fail(ERROR_REASON.USAGE, `no .planning folder here. Run ${runtimeCommand(ctx.projectRoot, 'new-project')} first.`);
  }
  let planning: string;
  try {
    planning = planningDir(ctx, ws);
  } catch (error) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, messageOf(error));
  }
  if (ws !== null && !isDirectory(planning)) return fail(ERROR_REASON.INVALID_ARGUMENT, `no workstream "${ws}"`);
  return good({ dir: path.join(planning, 'runs'), ws });
}

function removeOldRuns(folder: RunsFolder, now: number): void {
  for (const { record, file } of usableRuns([folder])) {
    if (now - Date.parse(record.changed) <= RETENTION_MS) continue;
    try {
      platformRemoveSync(file, {});
    } catch { /* another process removed it */ }
  }
}

/** `*` keeps each record out of git. An entry that is a link or says something else is replaced, not written through. */
function writeIgnoreFile(dir: string): Result<true> {
  const file = path.join(dir, '.gitignore');
  const stat = lstatOrNull(file);
  if (stat?.isFile() && readSmallRegularFile(file, 64) === '*\n') return good(true);
  // A folder can hold the files of the user, so it is not removed.
  if (stat?.isDirectory()) return fail(ERROR_REASON.RUN_UNUSABLE, `${file} is a folder and a file must be there. Move it, then start again.`);
  if (stat !== null) platformRemoveSync(file, {});
  platformWriteSync(file, '*\n');
  return good(true);
}

function createRun(ctx: ProjectContext, input: StartInput, parsed: Parsed, clock: Clock): Result<Started> {
  const grammar = grammarOf(input.workflow) as Grammar;
  const ws = parsed.ws ?? input.ws ?? input.activeWs ?? null;
  const target = newRunFolder(ctx, grammar, ws, parsed.ws ?? input.ws ?? null);
  if (!target.ok) return target;
  const folder = target.value;

  const values: Values = {};
  for (const flag of Object.values(grammar.flags)) {
    if (flag.required && parsed.values[flag.key] === undefined) return missingFlag(input.workflow, grammar, flag);
    values[flag.key] = parsed.values[flag.key] ?? unset(flag);
  }
  if (grammar.laneFlags) values['reviewers'] = parsed.values['reviewers'] ?? null;
  for (const sub of Object.values(grammar.subcommands ?? {})) values[sub.key] = parsed.values[sub.key] ?? null;
  for (const positional of grammar.positionals) {
    const value = parsed.values[positional.key];
    if (value === undefined && !positional.optional) {
      return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(input.workflow, grammar)}`);
    }
    values[positional.key] = value ?? null;
  }

  const now = clock.now();
  const time = new Date(now).toISOString();
  const run = `${input.workflow}-${crypto.randomBytes(8).toString('hex')}`;
  const record: RunRecord = {
    schema: 1, run, workflow: input.workflow, workstream: folder.ws, values, steps: {}, phase_folder: null, started: time, changed: time,
  };
  // Before the write: a folder that is refused leaves no record.
  const checked = checkedPhaseDir(ctx, record);
  if (!checked.ok) return checked;
  record.phase_folder = checked.value.folder;

  const file = path.join(folder.dir, `${run}.json`);
  let open: LoadedRun[];
  try {
    if (lstatOrNull(folder.dir)?.isSymbolicLink()) return unusable(file, 'its folder is a link');
    platformEnsureDir(folder.dir);
    const written = locked(folder.dir, () => {
      const ignored = writeIgnoreFile(folder.dir);
      if (!ignored.ok) return ignored;
      removeOldRuns(folder, now);
      open = openRuns(ctx, folder, record);
      // Created private first: the replace keeps the mode of the file it replaces.
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      writeRecord(file, record);
      return good(true);
    });
    if (!written.ok) return written;
  } catch (error) {
    return unusable(file, messageOf(error));
  }

  const all = allValues(ctx, { record, dir: folder.dir, file });
  if (!all.ok) return all;
  const notices = parsed.run === null ? [] : [`no record for ${parsed.run.slice(0, 80)}: a new run is started`];
  for (const other of open!) notices.push(`open run ${other.record.run}: ${resumeLine(ctx, other.record)}`);
  return good({ run, workflow: input.workflow, workstream: folder.ws, values: all.value.values, derived: all.value.derived, resumed: false, notices });
}

/** The other runs of the same workflow and phase in the folder. A workflow without a phase has none. */
function openRuns(ctx: ProjectContext, folder: RunsFolder, record: RunRecord): LoadedRun[] {
  const phase = phaseOf(record);
  if (phase === '') return [];
  const code = projectCodeOf(ctx, record.workstream);
  return usableRuns([folder])
    .filter((other) => other.record.workflow === record.workflow && samePhaseReference(phaseOf(other.record), phase, code));
}

function startRun(ctx: ProjectContext, input: StartInput): Result<Started> {
  requireProjectContext(ctx, 'startRun');
  const clock = input.clock ?? Date;
  const parsed = parseArguments(input.workflow, input.text, ctx.projectRoot);
  if (!parsed.ok) return parsed;
  const { ws, run } = parsed.value;
  if (ws !== null && input.ws && ws !== input.ws) {
    return fail(ERROR_REASON.FLAG_CONFLICT, `--ws is given as "${input.ws}" and as "${ws}"`);
  }
  if (run !== null) {
    const loaded = readRun(ctx, run);
    if (loaded.ok) return continueRun(ctx, loaded.value, input, parsed.value, clock);
    if (loaded.reason !== ERROR_REASON.RUN_NOT_FOUND) return loaded;
    // A record that is lost must not start a second run beside an open one of the same phase.
    const key = (grammarOf(input.workflow) as Grammar).positionals.find((p) => p.type === 'phase')?.key;
    const phase = key === undefined ? undefined : parsed.value.values[key];
    if (typeof phase === 'string') {
      // A workstream that the call names has phases of its own.
      const named = ws ?? input.ws ?? null;
      const open = usableRuns(lookupFolders(ctx))
        .find((other) => other.record.workflow === input.workflow && (named === null || other.record.workstream === named)
          && samePhaseReference(phaseOf(other.record), phase, projectCodeOf(ctx, other.record.workstream)));
      if (open !== undefined) {
        return fail(ERROR_REASON.RUN_NOT_FOUND, `no run record for ${run.slice(0, 80)}. An open run of this phase is ${open.record.run}: ${printableArg(resumeLine(ctx, open.record))}`);
      }
    }
  }
  return createRun(ctx, input, parsed.value, clock);
}

function setRunValue(
  ctx: ProjectContext,
  id: string,
  key: string,
  value: string,
  { clock = Date }: { clock?: Clock } = {},
): Result<{ run: string; key: string; value: string }> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const { record } = loaded.value;
  const { steps } = grammarOf(record.workflow) as Grammar;
  if (!Object.hasOwn(steps, key)) {
    return fail(ERROR_REASON.UNKNOWN_RUN_KEY, `a run of ${record.workflow} stores no value "${key}"`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return fail(ERROR_REASON.MISSING_ARGUMENT, `the value of "${key}" is empty`);
  const checked = textValue(key, trimmed);
  if (!checked.ok) return checked;
  if (steps[key]?.test(trimmed) === false) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `${key} does not take "${trimmed.slice(0, 80)}"`);
  }
  const written = updateRecord(loaded.value, (current) => good({
    ...current,
    steps: { ...current.steps, [key]: trimmed },
    changed: new Date(clock.now()).toISOString(),
  }));
  return written.ok ? good({ run: id, key, value: trimmed }) : written;
}

/**
 * The only writer of the typed state. `change` gets the newest state under the lock of the record, and its result
 * is checked as each read checks it. A refusal of `change`, or a bad result, leaves the file as it is.
 */
function updateRunState(
  ctx: ProjectContext,
  id: string,
  change: (state: RunState) => Result<RunState>,
  { clock = Date }: { clock?: Clock } = {},
): Result<RunState> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const written = updateRecord(loaded.value, (current) => {
    const changed = change(current.state ?? {});
    if (!changed.ok) return changed;
    // Checked in the form that the file gives back.
    const state = JSON.parse(JSON.stringify(changed.value)) as RunState;
    const fault = stateFault(grammarOf(current.workflow) as Grammar, state);
    if (fault !== null) return fail(ERROR_REASON.INVALID_ARGUMENT, `the run ${id} is not changed: ${fault}`);
    return good({ ...current, state, changed: new Date(clock.now()).toISOString() });
  });
  return written.ok ? good(written.value.state as RunState) : written;
}

function listRuns(ctx: ProjectContext): Result<Record<string, unknown>[]> {
  requireProjectContext(ctx, 'listRuns');
  return good(usableRuns(lookupFolders(ctx)).map(({ record }) => ({
    run: record.run,
    workflow: record.workflow,
    workstream: record.workstream,
    phase: phaseOf(record) || null,
    started: record.started,
    changed: record.changed,
    resume_command: resumeLine(ctx, record),
  })));
}

function endRun(ctx: ProjectContext, id: string): Result<{ run: string; ended: true }> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const { dir, file } = loaded.value;
  // Under the lock: a writer that has read the record would else write it again after the removal.
  return locked<{ run: string; ended: true }>(dir, () => {
    try {
      platformRemoveSync(file, {});
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? notFound(id) : unusable(file, messageOf(error));
    }
    return good({ run: id, ended: true });
  });
}

interface ResumeChanges { without?: readonly string[]; with?: readonly string[] }

/** The values of a run with the flags of `changes` taken out or set. The record stays as it is. */
function changedValues(record: RunRecord, changes: ResumeChanges): Result<{ values: Values; added: Set<string> }> {
  const grammar = grammarOf(record.workflow) as Grammar;
  const values: Values = { ...record.values };
  const added = new Set<string>();
  const unknown = (name: string): Result<never> => fail(
    ERROR_REASON.UNKNOWN_FLAG,
    `${record.workflow} has no flag ${name.slice(0, 80)}. ${usageOf(record.workflow, grammar)}`,
  );
  for (const name of changes.without ?? []) {
    if (!Object.hasOwn(grammar.flags, name)) return unknown(name);
    values[grammar.flags[name].key] = unset(grammar.flags[name]);
  }
  for (const text of changes.with ?? []) {
    const space = text.indexOf(' ');
    const name = space === -1 ? text : text.slice(0, space);
    if (!Object.hasOwn(grammar.flags, name)) return unknown(name);
    const flag = grammar.flags[name];
    const rest = space === -1 ? '' : unquote(text.slice(space + 1).trim());
    if (flag.type === 'boolean') {
      if (rest !== '') return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} takes no value`);
      values[flag.key] = true;
    } else {
      if (rest === '') return fail(ERROR_REASON.FLAG_NEEDS_VALUE, `${name} needs a value`);
      const checked = textValue(name, rest);
      if (!checked.ok) return checked;
      if ((flag.values !== undefined && !permits(flag.values, rest)) || UNCARRIABLE_RE.test(rest)) {
        return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} does not take "${rest.slice(0, 80)}"`);
      }
      values[flag.key] = rest;
    }
    added.add(flag.key);
  }
  for (const [name, flag] of Object.entries(grammar.flags)) {
    const other = flag.conflicts?.find((f) => Boolean(values[grammar.flags[f].key]));
    if (values[flag.key] && other !== undefined) {
      return fail(ERROR_REASON.FLAG_CONFLICT, `${name} and ${other} cannot be given together`);
    }
  }
  return good({ values, added });
}

function resumeCommand(ctx: ProjectContext, id: string, changes: ResumeChanges = {}): Result<string> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const changed = changedValues(loaded.value.record, changes);
  if (!changed.ok) return changed;
  const { values, added } = changed.value;
  return good(resumeLine(ctx, { ...loaded.value.record, values }, added));
}

export = {
  GRAMMARS,
  MAX_TEXT_BYTES,
  RETENTION_MS,
  parseArguments,
  startRun,
  readRun,
  runValue,
  setRunValue,
  updateRunState,
  listRuns,
  endRun,
  resumeCommand,
  substituteRunRefs,
  isDirectory,
};
