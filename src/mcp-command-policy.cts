/**
 * The command policy of the MCP command tool (#7948).
 *
 * `resolveMcpCommand` reads the tokens of a client in the order in which `main()` of `gsd-tools.cjs` reads them. It
 * starts only a command that the registry declares with `mcp: true`, keeps the root of the call and each value that
 * is not declared as text inside the project, and gives back the command words first and the global flags after
 * them. The CLI then reads the command that was read here. Its only access to the machine is the read of real paths.
 *
 * `commandSettingRefusal` and `configWriteRefusal` keep the settings that hold a command out of reach of MCP. For
 * `from-gsd2 --force`, `commandSettingRefusal` also reads the config.json that the import replaces.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalVerbWords, CLI_SURFACE, GLOBAL_FLAGS, ownedPassthroughAt, readGlobalValue, splitDottedCommand,
} from './cli-surface.cjs';
import type { VerbSpec } from './cli-surface.cjs';
import { isFlagToken, positionalWords } from './command-arg-projection.cjs';
import { COMMAND_CONFIG_KEYS, isCommandConfigKey } from './configuration.cjs';
import { realPathOnDisk, validatePath } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7948: the store is an `export =` module
import workstreamStore = require('./active-workstream-store.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7948: config-file-read exports through `export =`
import configFileRead = require('./config-file-read.cjs');

export interface McpCommandRequest {
  family?: unknown;
  subcommand?: unknown;
  args?: unknown;
  /** The project folder of the server. */
  root: string;
  /** The server folder: the folder of a call with no `--cwd`, and the base of a relative one. Default: `root`. */
  cwd?: string;
  /** The checkout of the server when its project folder is outside it: a linked worktree with no `.planning`. */
  checkout?: string;
  /**
   * The folder of a configured planning store; a path in it is accepted as a path in the project is. A function
   * names the store for the folder of the call, which only the policy knows.
   */
  store?: string | ((folder: string) => string | undefined);
}

export type McpCommandResolution =
  | { ok: true; family: string; subcommand: string | undefined; args: string[]; cwd: string; projectDir?: string }
  | { ok: false; reason: string };

/** A refusal; `reason` is one sentence that names a command or a flag and no path of the machine. */
class Refusal extends Error {}

function refuse(reason: string): never {
  throw new Refusal(reason);
}

/** `text` when it can stand in a reason: a command or flag name, never a path. */
function named(text: string, fallback: string): string {
  return /^-{0,2}[A-Za-z0-9_][A-Za-z0-9_.-]{0,60}$/.test(text) ? text : fallback;
}

/** Whether `main()` reads `token` as a global flag, or as the start of one, when it is before a bare `--`. */
function isGlobalFlag(token: string): boolean {
  return [...GLOBAL_FLAGS.valueFlags, ...GLOBAL_FLAGS.booleanFlags].some((flag) => token === `--${flag}`)
    || GLOBAL_FLAGS.eqFlags.some((flag) => token.startsWith(`--${flag}=`));
}

function occurrences(args: string[], flag: string): number {
  return args.filter((arg) => arg === `--${flag}` || (GLOBAL_FLAGS.eqFlags.includes(flag) && arg.startsWith(`--${flag}=`))).length;
}

/**
 * Removes `--<flag> <value>` or `--<flag>=<value>` from `args` and gives the value back. A second occurrence is
 * refused: `main()` reads one of them, and which one depends on the position.
 */
function takeFlag(args: string[], flag: string): string | undefined {
  if (occurrences(args, flag) > 1) refuse(`--${flag} is given more than one time.`);
  const read = readGlobalValue(args, flag);
  if (read === null) return undefined;
  if (read.value === null) refuse(`--${flag} has no value.`);
  args.splice(read.at, read.count);
  return read.value;
}

/** The declared key of the command: the longest one that its words name, with the aliases of the routers. */
function declaredKey(command: string, sub: string | undefined, third: string | undefined): string | null {
  const candidates: string[] = [];
  if (command === 'progress') candidates.push('progress.bar');
  else if (command === 'stats') candidates.push('stats.json');
  else if (command === 'state' && !sub) candidates.push('state.load');
  else {
    const verb = command === 'check' ? sub?.replaceAll('.', '-') : sub;
    if (verb && third) candidates.push(`${command}.${verb}.${third}`);
    if (verb) candidates.push(`${command}.${verb}`);
    candidates.push(command);
  }
  return candidates.find((key) => Object.hasOwn(CLI_SURFACE, key)) ?? null;
}

/** The indexes in `args` of the values that the verb declares as text. */
function textIndexes(args: string[], key: string): Set<number> {
  const spec: VerbSpec = CLI_SURFACE[key];
  const text = new Set(spec.mcpText ?? []);
  const found = new Set<number>();
  if (text.size === 0) return found;

  // Each word is replaced by its index, so the one reader of positional words also gives their places.
  const places = args.map((arg, i) => (isFlagToken(arg) ? arg : String(i)));
  const words = positionalWords(places, spec, key.split('.').length).map(Number);
  words.forEach((index, n) => {
    if (text.has('<1+>') || text.has(`<${n + 1}>`) || (n >= 1 && text.has('<2+>'))) found.add(index);
  });

  for (let i = 0; i < args.length; i++) {
    if (!isFlagToken(args[i])) continue;
    const eqAt = args[i].indexOf('=');
    const name = args[i].slice(2, eqAt > 2 ? eqAt : undefined);
    const verbatim = spec.verbatimFlags?.includes(name) === true;
    if (eqAt > 2) {
      if (text.has(name) && spec.eqFlags?.includes(name)) found.add(i);
    } else if (spec.multiwordFlags?.includes(name)) {
      if (text.has(name)) for (let j = i + 1; j < args.length && !isFlagToken(args[j]); j++) found.add(j);
    } else if (i + 1 < args.length && (verbatim || !isFlagToken(args[i + 1]))) {
      if (text.has(name)) found.add(i + 1);
      // The value of a verbatim flag is never a flag itself.
      if (verbatim) i++;
    }
  }
  return found;
}

/** The strings of one token that a handler can use as a path. */
function pathCandidates(token: string): string[] {
  const whole = [token];
  const eqAt = token.indexOf('=');
  if (eqAt !== -1) whole.push(token.slice(eqAt + 1));
  // A handler that splits a list at the commas can trim each part.
  return [...whole, ...whole.flatMap((value) => value.split(',').flatMap((part) => [part, part.trim()]))]
    .filter((value) => value !== '');
}

/**
 * Whether `target` is one of `folders` or is in one of them, by real path. On Windows the folder of the call can have a
 * short name (`RUNNER~1`) where git gives the long one, so the real path is the one of `realPathOnDisk`.
 */
function isInside(target: string, folders: string[]): boolean {
  return folders.some((folder) => validatePath(target, folder, { allowAbsolute: true, realpath: realPathOnDisk }).safe);
}

/**
 * The folders of the project, and the folder of the call with each folder above it that is in them: a handler
 * resolves a value from one of these.
 */
function basesOf(folder: string, roots: string[]): string[] {
  const bases = [...roots];
  for (let dir = folder; isInside(dir, roots) && path.dirname(dir) !== dir; dir = path.dirname(dir)) bases.push(dir);
  return bases;
}

function staysInProject(token: string, bases: string[], allowed: string[]): boolean {
  return pathCandidates(token).every((value) => (
    !value.startsWith('~')
    && !value.includes('\0')
    // A `..` part is read after a link is followed by one reader and before it by another.
    && !value.split(/[\\/]/).includes('..')
    && bases.every((base) => isInside(path.resolve(base, value), allowed))
  ));
}

/** `value`, read from `from`, as an absolute path, when it is a folder of the project. */
function folderInProject(value: string, flag: string, from: string, roots: string[]): string {
  const folder = path.resolve(from, value);
  if (!isInside(folder, roots) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    refuse(`--${flag} must name the project root or a folder in it.`);
  }
  return folder;
}

function tokensOf(request: McpCommandRequest): string[] {
  const { family, subcommand, args = [] } = request;
  if (typeof family !== 'string' || family === '') refuse('The "family" must be a non-empty string.');
  if (subcommand !== undefined && typeof subcommand !== 'string') refuse('The "subcommand" must be a string.');
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) {
    refuse('The "args" must be a list of strings.');
  }
  return [family, ...(subcommand ? [subcommand] : []), ...args];
}

function resolve(request: McpCommandRequest): McpCommandResolution {
  let args = tokensOf(request);

  // The order below is the order of main() in gsd-core/bin/gsd-tools.cjs.
  let passthrough: string[] = [];
  const owned = ownedPassthroughAt(args);
  if (owned !== -1) passthrough = args.splice(owned);

  // The dispatcher adds --json-errors and --raw to each call, so those of the client are not passed on. Only the
  // first --json-errors is removed, as main() removes it; a second one stays and is refused below.
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
  const jsonErrorsAt = args.indexOf('--json-errors');
  if (jsonErrorsAt !== -1) args.splice(jsonErrorsAt, 1);
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
  const contract = args.filter((arg) => arg.startsWith('--exit-contract='));
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
  args = args.filter((arg) => !arg.startsWith('--exit-contract='));

  const late = args.indexOf('--');
  if (passthrough.length === 0 && late !== -1) passthrough = args.splice(late);

  const from = request.cwd ?? request.root;
  const roots = request.checkout === undefined ? [request.root] : [request.root, request.checkout];
  const cwdValue = takeFlag(args, 'cwd');
  const cwd = cwdValue === undefined ? from : folderInProject(cwdValue, 'cwd', from, roots);
  const projectValue = takeFlag(args, 'project-dir');
  const projectDir = projectValue === undefined ? undefined : folderInProject(projectValue, 'project-dir', from, roots);

  // #7877: `--run` loads the record of a workflow run, which can be in another checkout. main() reads it here, before
  // `--ws`, so no reader below may take it as its value.
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7877: a global flag (GLOBAL_FLAGS), which MCP does not take
  if (args.some((arg) => arg === '--run' || arg.startsWith('--run='))) refuse('--run is not available from MCP.');

  if (occurrences(args, 'ws') > 1) refuse('--ws is given more than one time.');
  let workstream: string | null;
  try {
    ({ value: workstream, args } = workstreamStore.parseCliWorkstream(args));
  } catch {
    refuse('--ws has no value.');
  }

  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: a global flag (GLOBAL_FLAGS), removed here as main() removes it, before the verb is known
  args = args.filter((arg) => arg !== '--raw');
  const pick = takeFlag(args, 'pick');
  const fallback = takeFlag(args, 'default');

  if (args[0] === 'query') args.shift();
  const dotAt = args[0]?.indexOf('.') ?? -1;
  // Each part of a dotted name is a word: a part that is a flag would be read by main() and not here.
  if (dotAt !== -1 && [args[0].slice(0, dotAt), args[0].slice(dotAt + 1)].some((part) => part === '' || part.startsWith('-'))) {
    refuse('A part of a dotted command name is empty or starts with "-".');
  }
  args = canonicalVerbWords(splitDottedCommand(args));
  if (args.some(isGlobalFlag)) refuse('A global flag is left in the command. Give each global flag one time.');

  const [command, sub] = args;
  if (!command) refuse('The call names no command.');
  const key = declaredKey(command, sub, args[2]);
  // #7875: a `gsd_exec` command runs a program of the caller. The dispatcher starts `gsd-tools` as `gsd_run`.
  if (key !== null && CLI_SURFACE[key].launcher === 'gsd_exec') {
    refuse(`The command "${key}" runs only through gsd_exec, so it is not available from MCP.`);
  }
  if (key === null || CLI_SURFACE[key].mcp !== true) {
    const shown = key ?? [command, sub].map((word) => named(word ?? '', '')).filter(Boolean).join(' ');
    refuse(shown ? `The command "${shown}" is not available from MCP.` : 'The command is not available from MCP.');
  }

  const globals = [
    ...(projectDir === undefined ? [] : ['--project-dir', projectDir]),
    ...(workstream === null ? [] : ['--ws', workstream]),
    ...(pick === undefined ? [] : ['--pick', pick]),
    ...(fallback === undefined ? [] : ['--default', fallback]),
    ...contract,
  ];

  const folder = projectDir ?? cwd;
  const bases = basesOf(folder, roots);
  const store = typeof request.store === 'function' ? request.store(folder) : request.store;
  const allowed = store === undefined ? roots : [...roots, store];
  const verbArgs = [...args, ...passthrough];
  const text = textIndexes(verbArgs, key);
  // The words of the command are declared names; each token after them is a value.
  for (let i = 1; i < verbArgs.length; i++) {
    if (text.has(i) || staysInProject(verbArgs[i], bases, allowed)) continue;
    const flag = [verbArgs[i], verbArgs[i - 1]].find((token) => token.startsWith('--'))?.split('=')[0] ?? '';
    const shown = named(flag, '');
    refuse(shown ? `A value of ${shown} is outside the project.` : `A value of "${key}" is outside the project.`);
  }
  for (const [flag, value] of [['--ws', workstream], ['--pick', pick], ['--default', fallback]] as const) {
    if (typeof value === 'string' && !staysInProject(value, bases, allowed)) refuse(`The value of ${flag} is outside the project.`);
  }

  const rest = args.slice(1);
  const subcommand = rest[0] ? rest.shift() : undefined;
  const resolved = { ok: true as const, family: command, subcommand, args: [...rest, ...globals, ...passthrough], cwd };
  return projectDir === undefined ? resolved : { ...resolved, projectDir };
}

type Accepted = Extract<McpCommandResolution, { ok: true }>;

/**
 * The request that the dispatched argv of `call` makes: the dispatcher adds its flags before a bare `--`. The
 * dispatcher leaves out `--raw` with `--pick`; `resolve` removes each `--raw`, so both forms read the same.
 */
function dispatched(request: McpCommandRequest, call: Accepted): McpCommandRequest {
  const dashes = call.args.indexOf('--');
  const end = dashes === -1 ? call.args.length : dashes;
  const args = [...call.args.slice(0, end), '--cwd', call.cwd, '--raw', '--json-errors', ...call.args.slice(end)];
  return { ...request, family: call.family, subcommand: call.subcommand, args };
}

const formOf = (call: Accepted) => JSON.stringify([call.family, call.subcommand, call.args, call.cwd, call.projectDir]);

export function resolveMcpCommand(request: McpCommandRequest): McpCommandResolution {
  try {
    const call = resolve(request);
    // What is dispatched must read back as what was examined here.
    if (call.ok && formOf(resolve(dispatched(request, call)) as Accepted) !== formOf(call)) {
      refuse('The call cannot be read in one way only.');
    }
    return call;
  } catch (err) {
    if (err instanceof Refusal) return { ok: false, reason: err.message };
    throw err;
  }
}

// ─── Settings that hold a command ────────────────────────────────────────────
//
// MCP does not change a setting whose value is run (`isCommandConfigKey`). A null is a value: in the file of a
// workstream it hides the value of the root file. A value that is not an object, at a section that holds a command
// setting, hides the section in the same way. The state tool writes no config.json.

/** The sections that hold a listed command setting. */
const COMMAND_SECTIONS: ReadonlySet<string> = new Set(COMMAND_CONFIG_KEYS.map((key) => key.slice(0, key.lastIndexOf('.'))));

/** The objects that the check of a config reads inside each other. No setting of GSD is this deep. */
const MAX_SETTING_DEPTH = 8;

/** The names that a refusal shows, and the characters of each. */
const SHOWN_NAMES = 5;
const SHOWN_LENGTH = 200;

/** The hops of a chain of links that are followed. */
const LINK_LIMIT = 40;

const IN_A_TERMINAL = 'with `gsd-tools config-set` in a terminal.';

const UNREADABLE_CONFIG = 'This config.json cannot be read and can hold a command setting, so MCP does not replace it. '
  + `Correct it in a terminal, and set command settings ${IN_A_TERMINAL}`;

const TOO_DEEP = `This config has more than ${MAX_SETTING_DEPTH} objects inside each other, so MCP does not use it.`;

const CONFIG_NOT_WRITTEN = 'gsd_write_state does not write config.json, or a file with a link that can lead to it. '
  + 'Change a setting with config-set or config-new-project. A setting that holds a command is set '
  + 'with gsd-tools in a terminal.';

const settingRefusal = (names: string[]) => {
  const shown = names.slice(0, SHOWN_NAMES)
    .map((name) => `"${name.length > SHOWN_LENGTH ? `...${name.slice(-SHOWN_LENGTH)}` : name}"`);
  const more = names.length > SHOWN_NAMES ? ` and ${names.length - SHOWN_NAMES} more` : '';
  return `${shown.join(', ')}${more}: GSD runs this setting, or a setting of this section, as a command, `
    + `so MCP does not change it. Set command settings ${IN_A_TERMINAL}`;
};

const isObject = (value: unknown): value is object => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The command settings that a parsed config holds, and each value that is not an object at a section of a listed one,
 * by name. A dotted literal key counts as the path that it spells. `null` when the config is too deep.
 */
function heldSettings(config: unknown, at = '', depth = 1): Array<[string, unknown]> | null {
  if (!isObject(config)) return [];
  if (depth > MAX_SETTING_DEPTH) return null;
  const found: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(config)) {
    const name = at === '' ? key : `${at}.${key}`;
    if (isCommandConfigKey(name) || (COMMAND_SECTIONS.has(name) && !isObject(value))) {
      found.push([name, value]);
      continue;
    }
    const below = heldSettings(value, name, depth + 1);
    if (below === null) return null;
    found.push(...below);
  }
  return found;
}

/** Whether the name of `file` is config.json on a file system that does not keep letter case or trailing dots. */
function namesConfig(file: string): boolean {
  const name = path.basename(file).replace(/\p{Default_Ignorable_Code_Point}/gu, '').split(':')[0].replace(/[. ]+$/, '');
  return name.normalize('NFKC').toUpperCase().toLowerCase() === 'config.json';
}

/** The longest path that the check reads, in characters. */
const MAX_CHECKED_PATH = 4096;

/** A file that the check cannot read: a path that is too long, or a cause that is not an absent file. */
class UncheckedFile extends Error {}

const UNCHECKED_FILE = 'GSD cannot check this file for a link to config.json, so MCP does not write it.';

/** Whether a file system call failed with one of `codes`. Another cause says nothing about the file. */
function failedWith(err: unknown, ...codes: string[]): boolean {
  return codes.includes((err as NodeJS.ErrnoException).code ?? '');
}

/**
 * Where a write to `file` goes: the end of its links, also when that file is not there. `null` when the chain is
 * longer than `LINK_LIMIT`. It reads a path as the write does, with `realPathOnDisk`, so a path above the path limit
 * of the native call names the same file for both. Throws `UncheckedFile` when a call cannot tell, and before any call
 * for a path of more than `MAX_CHECKED_PATH` characters: Windows has a limit of 32,767, and nothing shows which error
 * it gives above it. An "absent" error there would hide a broken link.
 */
function writeTarget(file: string): string | null {
  if (file.length > MAX_CHECKED_PATH) throw new UncheckedFile();
  try {
    return realPathOnDisk(file);
  } catch (err) {
    if (!failedWith(err, 'ENOENT', 'ENOTDIR', 'ELOOP')) throw new UncheckedFile();
    let at = file;
    for (let hops = 0; hops <= LINK_LIMIT; hops++) {
      let link: string;
      try {
        link = fs.readlinkSync(at);
      } catch (notRead) {
        // EINVAL: the entry is not a link.
        if (failedWith(notRead, 'EINVAL', 'ENOENT', 'ENOTDIR', 'ELOOP')) return at;
        throw new UncheckedFile();
      }
      // A relative link starts at the real folder of the link.
      let from = path.dirname(at);
      try {
        from = realPathOnDisk(from);
      } catch (notRead) {
        if (!failedWith(notRead, 'ENOENT', 'ENOTDIR', 'ELOOP')) throw new UncheckedFile();
        // The folder is named as it is spelled.
      }
      at = path.resolve(from, link);
    }
    return null;
  }
}

/**
 * Whether `file` is a config.json, in any spelling of its path, or can be one through a link: a chain of links that
 * can end at one, or a file with a second hard link. Throws `UncheckedFile` when a call cannot tell.
 */
function isConfigFile(file: string): boolean {
  if (namesConfig(file)) return true;
  const target = writeTarget(file);
  if (target === null || namesConfig(target)) return true;
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(target, { throwIfNoEntry: false });
  } catch (err) {
    if (!failedWith(err, 'ENOENT', 'ENOTDIR')) throw new UncheckedFile();
  }
  return stat !== undefined && stat.isFile() && stat.nlink > 1;
}

/**
 * Why the state tool does not write `file` of `planningFolder`, or `null`. It writes no config.json, and no file
 * below a folder with that name.
 */
export function configWriteRefusal(file: string, planningFolder: string): string | null {
  try {
    const target = writeTarget(file) ?? file;
    let store = planningFolder;
    try {
      store = realPathOnDisk(planningFolder);
    } catch {
      // The folder is not there yet.
    }
    const parts = [path.relative(planningFolder, file), path.relative(store, target)].flatMap((at) => at.split(path.sep));
    return isConfigFile(file) || parts.some((part) => namesConfig(part)) ? CONFIG_NOT_WRITTEN : null;
  } catch (err) {
    if (err instanceof UncheckedFile) return UNCHECKED_FILE;
    throw err;
  }
}

/** The commands that write a file that the client names, and where each takes that name. */
export const FILE_WRITERS: Record<string, (words: string[], args: string[]) => string[]> = {
  'frontmatter set': (words) => words.slice(0, 1),
  'frontmatter merge': (words) => words.slice(0, 1),
  'uat complete-session': (words) => words.slice(0, 1),
  'intel patch-meta': (words) => words.slice(0, 1),
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: each value of the flag is examined, whichever one the command reads
  'review-scope append': (_words, args) => args.filter((_arg, i) => args[i - 1] === '--reviews-file'),
  // Its two output flags, each in both forms.
  'prompt-budget': (_words, args) => args.flatMap((arg, i) => (
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: each value of each flag is examined, whichever one the command reads
    /^--output-(prompt|metadata)$/.test(args[i - 1] ?? '') ? [arg] : /^--output-(?:prompt|metadata)=(.*)$/s.exec(arg)?.slice(1) ?? []
  )),
};

/** Why the accepted command is refused for what it would do to a command setting, or `null`. */
export function commandSettingRefusal(
  call: Extract<McpCommandResolution, { ok: true }>,
  projectFolder: string,
): string | null {
  const { family, subcommand, args } = call;
  if (family === 'config-set') {
    return subcommand !== undefined && isCommandConfigKey(subcommand) ? settingRefusal([subcommand]) : null;
  }
  if (family === 'config-new-project') {
    let choices: unknown;
    try {
      choices = JSON.parse(subcommand ?? '');
    } catch {
      // The command refuses choices that are not JSON, and writes nothing.
      return null;
    }
    const chosen = heldSettings(choices);
    if (chosen === null) return TOO_DEEP;
    return chosen.length === 0 ? null : settingRefusal(chosen.map(([name]) => name));
  }
  // `prompt-budget` has no subcommand: its first word is a flag.
  const command = family === 'prompt-budget' ? family : `${family} ${subcommand ?? ''}`;
  const all = [family, ...(subcommand ? [subcommand] : []), ...args];
  const folders = [projectFolder, call.cwd];
  if (Object.hasOwn(FILE_WRITERS, command)) {
    const spec: VerbSpec = CLI_SURFACE[command.replace(' ', '.')];
    const named = FILE_WRITERS[command](positionalWords(all, spec, 2), all);
    try {
      if (!named.some((file) => folders.some((folder) => isConfigFile(path.resolve(folder, file))))) return null;
    } catch (err) {
      if (err instanceof UncheckedFile) return UNCHECKED_FILE;
      throw err;
    }
    return `The command "${command}" does not write config.json from MCP, because it can remove a command setting. `
      + `Set command settings ${IN_A_TERMINAL}`;
  }
  // `from-gsd2 --force` replaces the config.json of the folder that it imports into.
  if (family !== 'from-gsd2') return null;
  // The words of the command end where the global flags start; main() takes those away.
  const words = [subcommand ?? '', ...args];
  const globalsAt = words.findIndex(isGlobalFlag);
  const own = globalsAt === -1 ? words : words.slice(0, globalsAt);
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: the two boolean flags of from-gsd2, read before the command starts
  if (!own.includes('--force') || own.includes('--dry-run')) return null;
  // As `cmdFromGsd2` reads it: the first `--path`, from the project folder; a `.gsd` folder stands for its parent.
  // eslint-disable-next-line local/named-args-spec-from-registry -- #7948: the value of --path, read before the command starts
  const at = own.indexOf('--path');
  const source = path.resolve(projectFolder, (at === -1 ? undefined : own[at + 1]) ?? '');
  const folder = path.basename(source) === '.gsd' ? path.dirname(source) : source;
  const file = path.join(folder, '.planning', 'config.json'); // allow-adhoc-config-merge: one layer is examined for its command settings; no value is resolved
  let held: Array<[string, unknown]> | null;
  try {
    const text = configFileRead.readConfigFileBounded(file);
    held = text === null ? [] : heldSettings(JSON.parse(text));
  } catch {
    return UNREADABLE_CONFIG;
  }
  if (held === null) return TOO_DEEP;
  // The replaced file is the lowest one of its project: the removal of a null or of a section value shows nothing.
  const lost = held.filter(([name, value]) => value !== null && isCommandConfigKey(name)).map(([name]) => name);
  return lost.length === 0 ? null : settingRefusal(lost);
}
