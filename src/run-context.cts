/**
 * Run context (ADR-7874 D1 to D4, #7877): the one owner of the argument grammar of each workflow, of the run record,
 * and of the values that a read computes. A failure is a value with a reason; the router is what calls error().
 *
 * GRAMMARS is the one table of the grammars: the parser knows no workflow. A value that a call does not give is
 * `null` in the record and is refused as `@run:<key>`. A resume command carries each kept flag, with its value, the
 * subcommand and the positionals; when one line cannot give the same values back, it carries only `--ws` and `--run`.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
import { execGit, platformEnsureDir, platformRemoveSync, platformWriteSync, saysNoRepository } from './shell-command-projection.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import { resolveGsdHome } from './runtime-homes.cjs';
import { runtimeCommand } from './runtime-slash.cjs';
import { validateActiveWorkstreamName } from './workstream-name-policy.cjs';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7888: quick-batch.cjs is an export= CommonJS module
import quickBatch = require('./quick-batch.cjs');

const { ERROR_REASON } = io;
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
  onResume: 'keep' | 'drop';
  /** Flags that cannot stand beside this one. */
  conflicts?: readonly string[];
  /** The permitted values of a value flag. */
  values?: readonly string[] | RegExp;
  /** The flags that this flag stands for: it gives each of them, and all of them together give it. */
  implies?: readonly string[];
}
/** A first word that takes the next word as its value, in place of the positionals. */
interface Subcommand { key: string; usage: string; pattern: RegExp }
interface Grammar {
  positionals: readonly Positional[];
  flags: Readonly<Record<string, Flag>>;
  subcommands?: Readonly<Record<string, Subcommand>>;
  /** Flags that the workflow refuses with a text of its own. */
  refused?: Readonly<Record<string, () => string>>;
  /** `edges`: flags count only before the text and at its end. */
  flagsAt?: 'edges';
  /** Value flags that cannot stand beside a text in the positionals. */
  textConflicts?: readonly string[];
  /** The flag of the command that leads to this workflow; dropped when it is the first token. */
  entryFlag?: string;
  /** Values that a step of the workflow stores with `run set`, each with the pattern it has, if any. */
  steps: Readonly<Record<string, RegExp | null>>;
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
    steps: { task_text: null, task_dir_name: PHASE_RE, branch_name: null, annotated_hooks: /^(true|false)$/ },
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
    steps: { batch_id: PHASE_RE, batch_written: /^yes$/ },
    // #7888: a list in the text beside --file or --resume is a conflict, as two flags are.
    textConflicts: ['--file', '--resume'],
    project: 'required',
    command: 'quick-batch',
  },
  fast: { positionals: [TASK], flags: {}, steps: { task_text: null, commit_message: null }, project: 'optional', command: 'fast' },
});

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ID_RE = new RegExp(`^(${Object.keys(GRAMMARS).join('|')})-[0-9a-f]{16}$`);
/** Step values that may start with "-": a shipped block writes them only inside a longer argument. */
const DASH_VALUES: ReadonlySet<string> = new Set(['phase_name']);

/** `null`: the call did not give the value. */
type Values = Record<string, string | boolean | null>;

interface RunRecord {
  schema: 1;
  run: string;
  workflow: string;
  workstream: string | null;
  values: Values;
  steps: Record<string, string>;
  phase_folder: string | null;
  started: string;
  changed: string;
}

interface LoadedRun { record: RunRecord; dir: string; file: string }
interface Clock { now(): number }

function good<T>(value: T): Result<T> {
  return { ok: true, value };
}
/**
 * The one place where a failure of a run becomes a message, for the terminal and for `--json-errors`: a run id, an
 * argument or a file name that it quotes is shown with its control and invisible characters escaped (#7888). Commands
 * in the message stay as they are.
 */
function fail<T = never>(reason: Reason, message: string): Result<T> {
  return { ok: false, reason, message: io.printableMessage(message) };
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

const permits = (values: readonly string[] | RegExp, value: string): boolean =>
  (values instanceof RegExp ? values.test(value) : values.includes(value));

// ─── The argument text ───────────────────────────────────────────────────────

/** `at`: where `raw` starts in the tokenized text. */
interface Token { raw: string; plain: string; at: number }

const isQuote = (c: string): boolean => c === '"' || c === "'";

/** The end of the quoted span that opens at `at`, or -1: a quote closes only before a space or the end. */
function closingQuote(text: string, at: number): number {
  for (let i = text.indexOf(text[at], at + 1); i !== -1; i = text.indexOf(text[at], i + 1)) {
    if (i + 1 === text.length || text[i + 1] === ' ') return i;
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
      const checked = textValue(name, value);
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
    if (values[flag.key] !== true && !implied.every((key) => values[key] === true)) continue;
    for (const key of [flag.key, ...implied]) values[key] = true;
  }
  return good(values);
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
function parseArguments(workflow: string, text: string): Result<Parsed> {
  const grammar = grammarOf(workflow);
  if (grammar === null) return unknownWorkflow(workflow);
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `the arguments are longer than ${MAX_TEXT_BYTES} bytes`);
  }
  const split = grammar.flagsAt === 'edges' ? splitEdges(text, grammar) : splitWords(text, grammar);
  if (!split.ok) return split;
  const { given, words, lines, literal, total } = split.value;

  const run = typeof given['run'] === 'string' ? given['run'] : null;
  const ws = typeof given['ws'] === 'string' ? given['ws'] : null;
  if (ws !== null && !validateActiveWorkstreamName(ws).ok) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `invalid workstream name: "${ws}"`);
  }
  const flags = flagValues(grammar, given);
  if (!flags.ok) return flags;
  const values = flags.value;

  const unknownFlag = (word: string): Result<never> => fail(
    ERROR_REASON.UNKNOWN_FLAG,
    `unknown flag ${word}. ${usageOf(workflow, grammar)}`,
  );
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
  const beside = grammar.textConflicts?.find((flag) => typeof values[grammar.flags[flag].key] === 'string');
  if (beside !== undefined && grammar.positionals.some((p) => typeof values[p.key] === 'string')) {
    return fail(ERROR_REASON.FLAG_CONFLICT, `${beside} cannot stand beside a task list. ${usageOf(workflow, grammar)}`);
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
  `the run record ${file} cannot be used: ${why}`,
);

/** The names in `dir` that git tracks, or null when git cannot say. A tracked record is content of the repository. */
function trackedNames(dir: string): Set<string> | null {
  const result = execGit(['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', 'ls-files', '--', '.'], {
    cwd: fs.realpathSync(dir),
    env: { LC_ALL: 'C' },
  });
  if (result.exitCode === 0) return new Set(result.stdout.split('\n').filter(Boolean));
  if (result.exitCode === 127 || saysNoRepository(result.stderr)) return new Set();
  return null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): boolean =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const isText = (value: unknown, name = 'value'): boolean => typeof value === 'string' && value !== '' && textValue(name, value).ok;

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
      : value === null || (oneLine(value) && (flag.values === undefined || permits(flag.values, value)));
    if (!fits) return `its value "${flag.key}" is not valid`;
  }
  for (const sub of subcommands) {
    const value = values[sub.key];
    if (value !== null && !(typeof value === 'string' && sub.pattern.test(value))) return `its value "${sub.key}" is not valid`;
  }
  const stepFits = ([key, value]: [string, unknown]): boolean =>
    Object.hasOwn(grammar.steps, key) && isText(value, key) && (grammar.steps[key]?.test(value as string) ?? true);
  if (!Object.entries(steps).every(stepFits)) return 'a step value is not valid';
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

function writeRecord(file: string, record: RunRecord): void {
  platformWriteSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

/** Reads the record again under its lock, applies `change`, and replaces the file in one step. */
function updateRecord(loaded: LoadedRun, change: (record: RunRecord) => Result<RunRecord>): Result<RunRecord> {
  const folder: RunsFolder = { dir: loaded.dir, ws: loaded.record.workstream };
  return locked(loaded.dir, () => {
    const current = loadRecord(folder, loaded.record.run);
    if (current === null) return notFound(loaded.record.run);
    if (!current.ok) return current;
    const next = change(current.value.record);
    if (next.ok) writeRecord(loaded.file, next.value);
    return next;
  });
}

// ─── Derived values ──────────────────────────────────────────────────────────

/** resolvePhase reads the workstream of the environment, so it is set for the one call. */
function phaseDirectory(ctx: ProjectContext, ws: string | null, phase: string): string | null {
  const before = process.env['GSD_WORKSTREAM'];
  if (ws === null) delete process.env['GSD_WORKSTREAM'];
  else process.env['GSD_WORKSTREAM'] = ws;
  try {
    const resolution = resolvePhase(ctx, phase);
    const directory = resolution.status === 'directory' ? (resolution.phase as { directory?: string } | null)?.directory : undefined;
    return directory === undefined ? null : path.resolve(ctx.projectRoot, directory);
  } finally {
    if (before === undefined) delete process.env['GSD_WORKSTREAM'];
    else process.env['GSD_WORKSTREAM'] = before;
  }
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
    return fail(ERROR_REASON.INVALID_ARGUMENT, messageOf(error));
  }
  if (found === null) return good({ dir: '', folder: record.phase_folder });
  const folder = path.basename(found);
  if (isUnsafeFolderName(folder)) {
    return fail(ERROR_REASON.UNSAFE_PHASE_FOLDER, `the phase folder "${folder}" holds a character that a command cannot carry. Rename it.`);
  }
  if (record.phase_folder !== null && record.phase_folder !== folder) {
    return fail(ERROR_REASON.PHASE_MOVED, `phase ${phase} was in "${record.phase_folder}" and is now in "${folder}". Start a new run.`);
  }
  return good({ dir: toPosix(found), folder });
}

/** The words of the resume command. A value that they cannot carry is left out: the run keeps it. */
function resumeArguments(record: RunRecord): string {
  const grammar = grammarOf(record.workflow) as Grammar;
  const flags = Object.entries(grammar.flags).flatMap(([name, flag]) => {
    const value = record.values[flag.key];
    if (flag.onResume !== 'keep') return [];
    if (typeof value === 'string') return [name, value.includes(' ') ? `"${value}"` : value];
    return value === true ? [name] : [];
  });
  const subcommand = Object.entries(grammar.subcommands ?? {}).flatMap(([word, sub]) => {
    const value = record.values[sub.key];
    return typeof value === 'string' ? [word, value] : [];
  });
  const positionals = grammar.positionals.map((p) => record.values[p.key]).filter((v): v is string => typeof v === 'string');
  const ws = record.workstream === null ? [] : ['--ws', record.workstream];
  const words = [...subcommand, ...positionals, ...flags, ...ws, '--run', record.run].join(' ');
  const again = parseArguments(record.workflow, words);
  // A command is one line, and it must give back exactly the values of the record.
  const carried = !/[\t\r\n]/.test(words)
    && again.ok
    && again.value.ws === record.workstream
    && again.value.run === record.run
    && Object.entries(record.values).every(([key, value]) => again.value.values[key] === value
      || (again.value.values[key] === undefined && (value === false || value === null)));
  return carried ? words : [...ws, '--run', record.run].join(' ');
}

/** The project code that the workstream `ws` configures, or null. */
function projectCodeOf(ctx: ProjectContext, ws: string | null): string | null {
  return phaseDirectoryOptions(ctx, undefined, '', ws).projectCode;
}

/** The phase of the run, zero-padded. A custom id stays whole. */
function paddedPhase(ctx: ProjectContext, record: RunRecord): string {
  const phase = phaseOf(record);
  if (phase === '') return '';
  const body = stripConfiguredProjectCodePrefix(phase, projectCodeOf(ctx, record.workstream));
  return isCustomPhaseId(body) ? body : normalizePhaseName(body);
}

function resumeLine(ctx: ProjectContext, record: RunRecord): string {
  const [name, ...rest] = (grammarOf(record.workflow) as Grammar).command.split(' ') as [string, ...string[]];
  return [runtimeCommand(ctx.projectRoot, name), ...rest, resumeArguments(record)].join(' ');
}

/** The workstream whose planning paths the run uses: that of its batch, which can be in another scope (#7888). */
function scopeOf(ctx: ProjectContext, record: RunRecord): string | null {
  const id = record.workflow === 'quick-batch' ? record.steps['batch_id'] ?? record.values['resume'] : null;
  if (typeof id !== 'string') return record.workstream;
  const found = quickBatch.findBatchScope(ctx, id);
  return found.ok ? found.value : record.workstream;
}

const quickDirOf = (ctx: ProjectContext, record: RunRecord): string =>
  toPosix(path.join(planningDir(ctx, scopeOf(ctx, record)), 'quick'));

/** `null`: the run has no such value, and `@run:` of it is refused. */
const DERIVED: Readonly<Record<string, (ctx: ProjectContext, record: RunRecord) => string | null>> = Object.freeze({
  planning_root: (ctx, record) => toPosix(planningDir(ctx, record.workstream)),
  roadmap_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).roadmap),
  state_path: (ctx, record) => toPosix(planningPaths(ctx, scopeOf(ctx, record)).state),
  quick_dir: quickDirOf,
  quick_batches_dir: (ctx, record) => toPosix(path.join(planningDir(ctx, scopeOf(ctx, record)), 'quick-batches')),
  task_dir: (ctx, record) => {
    const name = record.workflow === 'quick' ? record.steps['task_dir_name'] : undefined;
    return name === undefined ? null : `${quickDirOf(ctx, record)}/${name}`;
  },
  phase_padded: paddedPhase,
  // ADR-6178 D3: the resolved mode set of a quick run, in the form of `--quick-modes`.
  quick_modes: (_ctx, record) => (record.workflow !== 'quick' ? null
    : ['discuss', 'research', 'validate'].filter((mode) => record.values[mode] === true).join(',') || 'none'),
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
  if (Object.hasOwn(DERIVED, key)) {
    const value = DERIVED[key](ctx, record);
    return value === null ? fail(ERROR_REASON.UNKNOWN_RUN_KEY, `the run ${record.run} has no value "${key}"`) : good(value);
  }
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
  for (const [key, compute] of Object.entries(DERIVED)) {
    const value = compute(ctx, loaded.record);
    // A value that this run does not have is left out.
    if (value !== null) derived[key] = value;
  }
  const phaseDir = valueOf(ctx, loaded, 'phase_dir');
  if (!phaseDir.ok) return phaseDir;
  derived['phase_dir'] = String(phaseDir.value);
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
    const value = valueOf(ctx, loaded, key);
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
    const kept = !Object.values(grammar.flags).some((f) => f.key === key && f.onResume === 'drop');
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
      if (flag.onResume === 'drop') values[flag.key] = parsed.values[flag.key] ?? unset(flag);
    }
    return good({ ...current, values, changed: new Date(clock.now()).toISOString() });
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

/** The file that `quick-batch merge-manifest` writes beside the record of a run. It goes when the record goes. */
const mergeFileOf = (record: string): string => record.replace(/\.json$/, '-merge.json');

/** Remove the merge file of a record. The path of one that cannot be removed, such as a folder, else null. */
function removeMergeFile(record: string): string | null {
  try {
    platformRemoveSync(mergeFileOf(record), { force: true });
    return null;
  } catch {
    return mergeFileOf(record);
  }
}

function removeOldRuns(folder: RunsFolder, now: number): void {
  for (const { record, file } of usableRuns([folder])) {
    if (now - Date.parse(record.changed) <= RETENTION_MS) continue;
    removeMergeFile(file);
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
  for (const flag of Object.values(grammar.flags)) values[flag.key] = parsed.values[flag.key] ?? unset(flag);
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
  const parsed = parseArguments(input.workflow, input.text);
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
        return fail(ERROR_REASON.RUN_NOT_FOUND, `no run record for ${run.slice(0, 80)}. An open run of this phase is ${open.record.run}: ${resumeLine(ctx, open.record)}`);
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

function endRun(ctx: ProjectContext, id: string): Result<{ run: string; ended: true; left?: string }> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  const left = removeMergeFile(loaded.value.file);
  try {
    platformRemoveSync(loaded.value.file, {});
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? notFound(id) : unusable(loaded.value.file, messageOf(error));
  }
  return good({ run: id, ended: true, ...(left === null ? {} : { left }) });
}

function resumeCommand(ctx: ProjectContext, id: string): Result<string> {
  const loaded = readRun(ctx, id);
  return loaded.ok ? good(resumeLine(ctx, loaded.value.record)) : loaded;
}

export = {
  MAX_TEXT_BYTES,
  RETENTION_MS,
  parseArguments,
  startRun,
  readRun,
  runValue,
  setRunValue,
  listRuns,
  endRun,
  resumeCommand,
  substituteRunRefs,
};
