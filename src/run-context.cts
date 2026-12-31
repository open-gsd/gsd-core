/**
 * Run context (ADR-7874 D1 to D4, #7877): the one owner of the argument grammar of each workflow, of the run record,
 * and of the values that a read computes. A failure is a value with a reason; the router is what calls error().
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
import { execGit, platformEnsureDir, platformRemoveSync, platformWriteSync } from './shell-command-projection.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';
import { resolveGsdHome } from './runtime-homes.cjs';
import { runtimeCommand } from './runtime-slash.cjs';
import { validateActiveWorkstreamName } from './workstream-name-policy.cjs';

const { ERROR_REASON, printableArg } = io;
const { planningDir, planningRoot, planningPaths, withConfigFileLock } = planningWorkspace;
const { resolvePhase, phaseDirectoryOptions } = phaseLocator;
const { normalizePhaseName, samePhaseReference, stripConfiguredProjectCodePrefix, isCustomPhaseId, isUnsafeFolderName } = phaseId;
const { readSmallRegularFile } = capabilityLedger;
const { parseWorktreeEntries } = worktreeSafety;

type Reason = typeof ERROR_REASON[keyof typeof ERROR_REASON];
type Result<T> = { ok: true; value: T } | { ok: false; reason: Reason; message: string };

interface Positional { key: string; type: 'phase' | 'text'; usage: string }
interface Flag { key: string; type: 'boolean' | 'value'; default?: boolean; onResume: 'keep' | 'drop'; conflicts?: readonly string[] }
interface Grammar {
  positionals: readonly Positional[];
  flags: Readonly<Record<string, Flag>>;
  /** The flag of the command that leads to this workflow; dropped when it is the first token. */
  entryFlag?: string;
  /** Values that a step of the workflow stores with `run set`. */
  steps: readonly string[];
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

const GRAMMARS: Readonly<Record<string, Grammar>> = Object.freeze({
  'add-backlog': { positionals: [DESCRIPTION], flags: {}, entryFlag: '--backlog', steps: [], project: 'required', command: 'capture --backlog' },
  'add-phase': { positionals: [DESCRIPTION], flags: {}, steps: [], project: 'required', command: 'phase' },
  'insert-phase': {
    positionals: [{ key: 'after', type: 'phase', usage: '<after-phase>' }, DESCRIPTION],
    flags: { '--sibling': { key: 'sibling', type: 'boolean', default: false, onResume: 'keep' } },
    entryFlag: '--insert',
    steps: [],
    project: 'required',
    command: 'phase --insert',
  },
  'edit-phase': { positionals: [PHASE], flags: { '--force': FORCE }, entryFlag: '--edit', steps: [], project: 'required', command: 'phase --edit' },
  'remove-phase': { positionals: [PHASE], flags: {}, entryFlag: '--remove', steps: ['phase_name'], project: 'required', command: 'phase --remove' },
  'mvp-phase': {
    positionals: [PHASE],
    flags: { '--force': FORCE, '--text': { key: 'text', type: 'boolean', default: false, onResume: 'keep' } },
    steps: ['user_story'],
    project: 'required',
    command: 'mvp-phase',
  },
});

const MAX_TEXT_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 1024 * 1024;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const PHASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ID_RE = new RegExp(`^(${Object.keys(GRAMMARS).join('|')})-[0-9a-f]{16}$`);
/** Step values that may start with "-": a shipped block writes them only inside a longer argument. */
const DASH_VALUES: ReadonlySet<string> = new Set(['phase_name']);

type Values = Record<string, string | boolean>;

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
  const flags = Object.keys(grammar.flags).map((f) => `[${f}]`);
  return `Usage: ${workflow} ${[...grammar.positionals.map((p) => p.usage), ...flags, '[--ws <name>]', '[--run <id>]'].join(' ')}`;
}

// ─── The argument text ───────────────────────────────────────────────────────

interface Token { raw: string; plain: string }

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
    tokens.push({ raw, plain: unquote(raw) });
  }
  return tokens;
}

/** Line breaks and tabs count as spaces; one pair of quotes around the whole text is removed. */
function normalizeText(text: string): string {
  const flat = text.replace(/[\t\r\n]/g, ' ').trim();
  const first = flat[0] ?? '';
  const enclosed = flat.length >= 2 && isQuote(first) && flat.indexOf(first, 1) === flat.length - 1;
  return enclosed ? flat.slice(1, -1).trim() : flat;
}

interface Parsed { values: Values; ws: string | null; run: string | null }

/** Takes the declared flags out of the tokens; what is left are the words. */
function readFlags(tokens: Token[], grammar: Grammar): Result<{ given: Values; words: Token[] }> {
  const given: Values = {};
  const words: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (i === 0 && token.raw === '--') return good({ given, words: tokens.slice(1) });
    const eq = token.plain.startsWith('--') ? token.plain.indexOf('=') : -1;
    const name = eq === -1 ? token.plain : token.plain.slice(0, eq);
    const flag = Object.hasOwn(COMMON_FLAGS, name)
      ? COMMON_FLAGS[name]
      : Object.hasOwn(grammar.flags, name) ? grammar.flags[name] : undefined;
    if (flag === undefined) { words.push(token); continue; }
    // Beside free text, "--run" is the flag only before a run id; a description may say it.
    if (flag.key === 'run' && grammar.positionals.some((p) => p.type === 'text')) {
      const id = eq === -1 ? tokens[i + 1]?.plain : unquote(token.plain.slice(eq + 1));
      if (id === undefined || !ID_RE.test(id)) { words.push(token); continue; }
    }
    if (flag.type === 'boolean') {
      if (eq !== -1) return fail(ERROR_REASON.INVALID_ARGUMENT, `${name} takes no value`);
      given[flag.key] = true;
      continue;
    }
    let value = eq === -1 ? undefined : unquote(token.plain.slice(eq + 1));
    if (value === undefined && i + 1 < tokens.length && !(tokens[i + 1]).plain.startsWith('--')) {
      value = (tokens[++i]).plain;
    }
    if (!value) return fail(ERROR_REASON.FLAG_NEEDS_VALUE, `${name} needs a value`);
    if (Object.hasOwn(given, flag.key)) return fail(ERROR_REASON.FLAG_CONFLICT, `${name} is given more than one time`);
    given[flag.key] = value;
  }
  return good({ given, words });
}

function textValue(name: string, value: string): Result<string> {
  if (value.startsWith('-') && !DASH_VALUES.has(name)) {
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
  const tokens = tokenize(normalizeText(text));
  const total = tokens.length;
  if (grammar.entryFlag !== undefined && tokens[0]?.plain === grammar.entryFlag) tokens.shift();
  const flags = readFlags(tokens, grammar);
  if (!flags.ok) return flags;
  const { given, words } = flags.value;

  const run = typeof given['run'] === 'string' ? given['run'] : null;
  const ws = typeof given['ws'] === 'string' ? given['ws'] : null;
  if (ws !== null && !validateActiveWorkstreamName(ws).ok) {
    return fail(ERROR_REASON.INVALID_ARGUMENT, `invalid workstream name: "${ws}"`);
  }
  const values: Values = {};
  for (const flag of Object.values(grammar.flags)) {
    if (Object.hasOwn(given, flag.key)) values[flag.key] = given[flag.key];
  }

  const unknownFlag = (word: Token): Result<never> => fail(
    ERROR_REASON.UNKNOWN_FLAG,
    `unknown flag ${word.plain}. ${usageOf(workflow, grammar)}`,
  );
  let at = 0;
  for (const positional of grammar.positionals) {
    if (positional.type === 'phase') {
      if (words[at]?.plain.toLowerCase() === 'phase') at++;
      const word = words[at];
      if (word !== undefined) {
        if (word.plain.startsWith('--')) return unknownFlag(word);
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
    if (run === null) {
      return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(workflow, grammar)}`);
    }
  }
  const extra = words[at];
  if (extra !== undefined) {
    if (extra.plain.startsWith('--')) return unknownFlag(extra);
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

/** Why `raw` is not the record of `id` in the folder of `ws`, or null when it is. */
function recordFault(raw: unknown, id: string, ws: string | null): string | null {
  if (!isPlainObject(raw) || raw['schema'] !== 1) return 'its schema is not known';
  const workflow = raw['workflow'];
  const grammar = typeof workflow === 'string' ? grammarOf(workflow) : null;
  if (grammar === null || raw['run'] !== id || !id.startsWith(`${String(workflow)}-`)) return 'it names another run';
  if (raw['workstream'] !== ws) return 'it names another workstream';
  const { values, steps } = raw;
  if (!isPlainObject(values) || !isPlainObject(steps)) return 'it holds no values';
  const flags = Object.values(grammar.flags);
  const keys = new Set([...grammar.positionals.map((p) => p.key), ...flags.map((f) => f.key)]);
  if (Object.keys(values).some((key) => !keys.has(key))) return 'it holds a value that the workflow does not take';
  for (const positional of grammar.positionals) {
    const value = values[positional.key];
    const fits = isText(value) && (positional.type === 'phase' ? PHASE_RE.test(value as string) : !/[\t\r\n]/.test(value as string));
    if (!fits) return `its value "${positional.key}" is not valid`;
  }
  for (const flag of flags) {
    if (typeof values[flag.key] !== (flag.type === 'boolean' ? 'boolean' : 'string')) return `its value "${flag.key}" is not valid`;
  }
  if (Object.entries(steps).some(([key, value]) => !grammar.steps.includes(key) || !isText(value, key))) return 'a step value is not valid';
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
    // #7976: checkedPhaseDir checks the folder, so the refusal comes back as a result of the run.
    const resolution = resolvePhase(ctx, phase, { callerChecksFolder: true });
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

/** The words of the resume command. A value that they cannot carry is left out: the run keeps it. */
function resumeArguments(record: RunRecord): string {
  const grammar = grammarOf(record.workflow) as Grammar;
  const flags = Object.entries(grammar.flags)
    .filter(([, flag]) => flag.onResume === 'keep' && record.values[flag.key] === true)
    .map(([name]) => name);
  const positionals = grammar.positionals.map((p) => String(record.values[p.key]));
  const ws = record.workstream === null ? [] : ['--ws', record.workstream];
  const words = [...positionals, ...flags, ...ws, '--run', record.run].join(' ');
  const again = parseArguments(record.workflow, words);
  const carried = again.ok
    && again.value.ws === record.workstream
    && again.value.run === record.run
    && Object.keys(record.values).every((key) => again.value.values[key] === record.values[key] || record.values[key] === false);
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

const DERIVED: Readonly<Record<string, (ctx: ProjectContext, record: RunRecord) => string>> = Object.freeze({
  planning_root: (ctx, record) => toPosix(planningDir(ctx, record.workstream)),
  roadmap_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).roadmap),
  state_path: (ctx, record) => toPosix(planningPaths(ctx, record.workstream).state),
  phase_padded: paddedPhase,
  workstream_args: (_ctx, record) => (record.workstream === null ? '' : ` --ws ${record.workstream}`),
  resume_command: resumeLine,
});

/**
 * One value of a run: stored, or computed now and never stored. The first read that finds the phase folder keeps
 * its name in the record.
 */
function valueOf(ctx: ProjectContext, loaded: LoadedRun, key: string): Result<string | boolean> {
  const { record } = loaded;
  if (Object.hasOwn(record.values, key)) return good(record.values[key]);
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

/** Why the given arguments are not those of the run, or null. */
function resumeConflict(record: RunRecord, workflow: string, parsed: Parsed, ws: string | null, code: string | null): string | null {
  if (record.workflow !== workflow) return `it is a run of ${record.workflow}`;
  if (ws !== null && ws !== record.workstream) return 'the workstream differs';
  const grammar = grammarOf(workflow) as Grammar;
  for (const [key, value] of Object.entries(parsed.values)) {
    const positional = grammar.positionals.find((p) => p.key === key);
    const stored = record.values[key];
    const same = positional?.type === 'phase' ? samePhaseReference(String(value), String(stored), code) : value === stored;
    const kept = positional !== undefined || Object.values(grammar.flags).some((f) => f.key === key && f.onResume === 'keep');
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
      if (flag.onResume === 'drop') values[flag.key] = parsed.values[flag.key] ?? flag.default ?? false;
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

/** The folder that a new run of this context writes to. */
function newRunFolder(ctx: ProjectContext, grammar: Grammar, ws: string | null): Result<RunsFolder> {
  if (!isDirectory(planningRoot(ctx))) {
    if (grammar.project === 'optional') return good(homeRunsFolder());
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
  const target = newRunFolder(ctx, grammar, ws);
  if (!target.ok) return target;
  const folder = target.value;

  const values: Values = {};
  for (const flag of Object.values(grammar.flags)) values[flag.key] = parsed.values[flag.key] ?? flag.default ?? false;
  for (const positional of grammar.positionals) {
    const value = parsed.values[positional.key];
    if (value === undefined) {
      return fail(ERROR_REASON.MISSING_ARGUMENT, `${positional.usage} is missing. ${usageOf(input.workflow, grammar)}`);
    }
    values[positional.key] = value;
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
  if (!(grammarOf(record.workflow) as Grammar).steps.includes(key)) {
    return fail(ERROR_REASON.UNKNOWN_RUN_KEY, `a run of ${record.workflow} stores no value "${key}"`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return fail(ERROR_REASON.MISSING_ARGUMENT, `the value of "${key}" is empty`);
  const checked = textValue(key, trimmed);
  if (!checked.ok) return checked;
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

function endRun(ctx: ProjectContext, id: string): Result<{ run: string; ended: true }> {
  const loaded = readRun(ctx, id);
  if (!loaded.ok) return loaded;
  try {
    platformRemoveSync(loaded.value.file, {});
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? notFound(id) : unusable(loaded.value.file, messageOf(error));
  }
  return good({ run: id, ended: true });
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
