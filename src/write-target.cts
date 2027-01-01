/**
 * The one decision on a place that a `gsd_run` call writes to (#7875, ADR-7874 D7).
 *
 * The installer allows `gsd_run` without a permission prompt, so a model that a hostile text misleads
 * can call each of its verbs with each argument. A verb that takes the place it writes to from the
 * caller, or from the project config, asks this module first. `gsd_exec` has no allow rule and no
 * guard: it writes any path.
 *
 * `decideWriteTarget` is the decision; it takes the file system as a value. The guard below it holds
 * the call of this process.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: io.cjs is an export= module; goes when it has named exports
import io = require('./io.cjs');
const { error, ERROR_REASON, printableArg } = io;
import { validatePath, isContainedIn, realPathOf } from './security.cjs';
import { setWriteLinkGuard, execGit, type WritePlace } from './shell-command-projection.cjs';
import { getGlobalConfigDir, getDefaultGlobalConfigDir } from './runtime-homes.cjs';
import { getDirName, getProjectInstructionFile } from './runtime-name-policy.cjs';

/**
 * What a verb writes, which fixes the places it can take:
 * `scratch` — the planning folder or the temp folder; `document` — also the project instruction file;
 * `markdown` — also each `.md` file of a project with a planning folder, outside the configuration
 * folders of the runtimes;
 * `profile` — also the user profile in a configuration folder; `worktree` — below
 * `<root>/.claude/worktrees`, or the temp folder; `config-dir` — a configuration folder that the
 * installer computes, or the temp folder; `project-root` — a root whose `.planning` gets fixed names;
 * `graph-snapshot` — the fixed snapshot file beside the configured graph; `name` — a part of a file
 * name; `never` — a git hook or a runtime settings file.
 */
export type WriteKind =
  | 'scratch' | 'document' | 'markdown' | 'profile' | 'worktree' | 'config-dir'
  | 'project-root' | 'graph-snapshot' | 'name' | 'never';

/** The folder that the handler resolves a relative target against. */
export type WriteBase = 'project' | 'cwd' | 'process' | 'worktree';

/** One place that a verb writes and that the caller names, as the CLI surface registry declares it. */
export interface WriteTargetSpec {
  readonly kind: WriteKind;
  readonly base: WriteBase;
  /** The flag that names the place, without `--`. */
  readonly flag?: string;
  /** Or the index of the word that names it, counted from the command word. */
  readonly word?: number;
  /** The handler expands a leading `~`. */
  readonly tilde?: boolean;
  /** The place that the handler takes when no flag names one. It is checked as a named one is. */
  readonly fallback?: string;
  /**
   * With the global `--run` the handler makes this place itself, in the temporary folder, so it does not take the
   * fallback (#7878). A place that the call names is checked as without `--run`.
   */
  readonly madeByRun?: boolean;
}

export type RefusalReason =
  | 'outside' | 'git_folder' | 'settings_file' | 'runtime_folder' | 'link' | 'dot_dot'
  | 'stream_name' | 'not_a_name' | 'not_a_path' | 'never' | 'linked_store' | 'linked_file' | 'git_silent';

/** `resolved` is the full path that was checked, when the decision got that far. */
export type WriteDecision = { ok: true } | { ok: false; reason: RefusalReason; resolved?: string };

type PathImpl = typeof path.posix;

export interface WriteTargetEnv {
  readonly pathImpl: PathImpl;
  /** The absolute path with each link followed; null when a part of it is a link that does not resolve. */
  readonly resolve: (file: string) => string | null;
  /**
   * As `resolve`, but the short names of Windows stay. It differs from the path as given only where
   * a link is on the path, so it answers that question and no other: a place is judged by `resolve`.
   */
  readonly follow: (file: string) => string | null;
  /** True when the folder holds a planning file of GSD. */
  readonly hasPlanningMarker: (dir: string) => boolean;
  /** True when the folder holds the manifest of a project, so it is more than a planning store. */
  readonly holdsProject: (dir: string) => boolean;
  /** True when the folder is on disk. */
  readonly isFolder: (dir: string) => boolean;
  /** The index entries of git for `.planning` of the root, in any case; null when git gave no answer. */
  readonly planningIndex: (root: string) => string | null;
  /** True when a `.git` entry is at the root or above it. */
  readonly hasGitEntry: (root: string) => boolean;
  /** The nearest folder at or above `dir` that holds a `.git` entry, or `dir` itself. */
  readonly checkoutOf: (dir: string) => string;
  /** The project roots of the call. */
  readonly roots: readonly string[];
  /** The temp folders that the system defines. A home folder strictly below one keeps its files out. */
  readonly systemTempDirs: readonly string[];
  /** True for a path in the temp folder of this user, where the system keeps one for each user. */
  readonly inUserTemp: (resolved: string) => boolean;
  /** The temp folder that the environment names. It does not count when it holds a home folder. */
  readonly tempDirs: readonly string[];
  readonly homes: readonly string[];
  readonly configDirs: readonly string[];
  readonly globalConfigDirs: readonly string[];
  /** The names of a runtime's folder in a project, as `.claude`. */
  readonly configDirNames: readonly string[];
  /** Root-relative, with `/`. */
  readonly instructionFiles: readonly string[];
}

const STANDARD_STREAMS = new Set(['/dev/stdout', '/dev/stderr', '/dev/null']);
const WINDOWS_NUL = /^(\\\\\.\\)?nul$/i;
const SETTINGS_NAMES = new Set(['settings.json', 'settings.local.json', 'managed-settings.json']);
// A runtime loads code from these too. The registry declares the folders that the installer fills.
const CODE_FOLDERS = ['hooks', 'plugins', 'extensions', 'gsd-core', 'scripts'];
// The registry declares no MCP server file, and a runtime starts the programs that one in its folder names.
const MCP_NAMES = ['mcp.json', '.mcp.json', 'mcp_config.json', 'mcp-config.json'];
// Hermes names its MCP servers in this file, directly in its folder.
const DIRECT_SETTINGS_NAME = 'config.yaml';
const PROFILE_FILE = ['gsd-core', 'USER-PROFILE.md'];
const SNAPSHOT_FILE = '.last-build-snapshot.json';
const PROJECT_MANIFESTS = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'Gemfile', 'composer.json',
];

const REFUSED = (reason: RefusalReason): WriteDecision => ({ ok: false, reason });
const ALLOWED: WriteDecision = { ok: true };

/** The comparisons of one environment: Windows paths do not differ by case. */
function comparisons(env: WriteTargetEnv) {
  const fold = (p: string): string => (env.pathImpl.sep === '\\' ? p.toLowerCase() : p);
  const within = (target: string, root: string): boolean => isContainedIn(fold(target), fold(root), env.pathImpl);
  const same = (a: string, b: string): boolean => fold(a) === fold(b);
  const real = (dirs: readonly string[]): string[] =>
    dirs.map((d) => env.resolve(d)).filter((d): d is string => d !== null);
  return { fold, within, same, real };
}

/** The parts of a resolved path, lower case, as Windows reads them: trailing dots and spaces dropped. */
function partsOf(resolved: string, pathImpl: PathImpl): string[] {
  return resolved.slice(pathImpl.parse(resolved).root.length).split(pathImpl.sep).filter(Boolean)
    .map((part) => part.toLowerCase().replace(/(?<![. ])[. ]+$/, ''));
}

const importRoot = (dir: string, pathImpl: PathImpl): string =>
  (pathImpl.basename(dir) === '.gsd' ? pathImpl.dirname(dir) : dir);

interface SettingsNames {
  /** The names that are a settings file inside a configuration folder. */
  readonly inFolder: ReadonlySet<string>;
  /** The names that are one directly in a project root too. */
  readonly inRoot: ReadonlySet<string>;
  /** The folders of a configuration folder that hold programs or instructions of the runtime. */
  readonly folders: ReadonlySet<string>;
}

let settingsNames: SettingsNames | null = null;

/** The settings files and program folders of each runtime, derived from what the registry declares. */
function runtimeSettingsNames(): SettingsNames {
  if (settingsNames !== null) return settingsNames;
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: loaded on the first guarded write only; stays while it is lazy
  const { runtimes } = require('./capability-registry.cjs') as {
    runtimes: Record<string, { runtime?: {
      hooksSurface?: string; installSurface?: string; permissionWriter?: string | null;
      artifactLayout?: Record<string, ReadonlyArray<{ destSubpath: string }> | undefined>;
      hostBehaviors?: { sharedHooksDirName?: string };
    } }>;
  };
  const inFolder = new Set([...SETTINGS_NAMES, ...MCP_NAMES]);
  // `.mcp.json` is the MCP server file of a project.
  const inRoot = new Set(['.mcp.json']);
  const folders = new Set(CODE_FOLDERS);
  for (const { runtime = {} } of Object.values(runtimes)) {
    const surfaces = [runtime.hooksSurface ?? '', runtime.installSurface ?? ''];
    if (surfaces.some((s) => s.endsWith('-hooks-json'))) inFolder.add('hooks.json');
    if (surfaces.some((s) => s.endsWith('-toml'))) inFolder.add('config.toml');
    for (const { destSubpath } of Object.values(runtime.artifactLayout ?? {}).flatMap((entries) => entries ?? [])) {
      folders.add(destSubpath.split('/')[0].toLowerCase());
    }
    if (runtime.hostBehaviors?.sharedHooksDirName) folders.add(runtime.hostBehaviors.sharedHooksDirName.toLowerCase());
    if (runtime.permissionWriter) {
      for (const name of [`${runtime.permissionWriter}.json`, `${runtime.permissionWriter}.jsonc`]) {
        inFolder.add(name);
        inRoot.add(name);
      }
    }
  }
  settingsNames = { inFolder, inRoot, folders };
  return settingsNames;
}

/** A place that no kind opens: a `.git` folder, a runtime settings file, or a runtime's program folders. */
function protectedReason(resolved: string, env: WriteTargetEnv): RefusalReason | null {
  const parts = partsOf(resolved, env.pathImpl);
  if (parts.some((part) => part === '.git' || part === 'git~1')) return 'git_folder';
  if (env.pathImpl.sep === '\\' && parts.some((part) => part.includes(':'))) return 'stream_name';
  const base = parts[parts.length - 1] ?? '';
  if (base === '.claude.json') return 'settings_file';
  // `.vscode` is no configuration folder of the registry, but VS Code starts the servers of this file.
  if (base === 'mcp.json' && parts[parts.length - 2] === '.vscode') return 'settings_file';
  const { real, same } = comparisons(env);
  const settings = runtimeSettingsNames();
  const parent = env.pathImpl.dirname(resolved);
  if (settings.inRoot.has(base) && real(env.roots).some((root) => same(parent, root))) return 'settings_file';
  const globals = real(env.globalConfigDirs).map((d) => partsOf(d, env.pathImpl));
  // `.clinerules` is no configuration folder, but Cline starts the programs in its `hooks` folder.
  const names = new Set([...configNames(env), '.clinerules']);
  // The index of each part that follows a configuration folder.
  const inside = parts.flatMap((part, i) => (names.has(part) ? [i + 1] : []));
  for (const dir of globals) {
    if (dir.length < parts.length && dir.every((part, i) => part === parts[i])) inside.push(dir.length);
  }
  // Hermes keeps a whole configuration folder for each profile in `profiles/<name>`.
  inside.push(...inside.filter((i) => parts[i] === 'profiles').map((i) => i + 2));
  if (inside.length > 0 && settings.inFolder.has(base)) return 'settings_file';
  if (base === DIRECT_SETTINGS_NAME && inside.includes(parts.length - 1)) return 'settings_file';
  const isProfile = (i: number): boolean => parts.slice(i).join('/') === PROFILE_FILE.join('/').toLowerCase();
  if (inside.some((i) => settings.folders.has(parts[i] ?? '') && !isProfile(i))) return 'runtime_folder';
  return null;
}

const configNames = (env: WriteTargetEnv): Set<string> =>
  new Set(env.configDirNames.map((n) => n.toLowerCase()).filter((n) => n.startsWith('.')));

/**
 * True for a path inside a configuration folder of a runtime. In a project only a folder below the
 * root counts, so that a checkout below `.claude/worktrees` is none when it is the root.
 */
function inConfigFolder(target: string, root: string, env: WriteTargetEnv): boolean {
  const { within, real } = comparisons(env);
  const names = configNames(env);
  return partsOf(target, env.pathImpl).slice(partsOf(root, env.pathImpl).length, -1).some((part) => names.has(part))
    || real(env.globalConfigDirs).some((dir) => within(target, dir));
}

/** The parts of a folder without each `.claude/worktrees/<name>`, which is no configuration folder. */
function partsOutsideWorktrees(dir: string, pathImpl: PathImpl): string[] {
  const parts = partsOf(dir, pathImpl);
  for (let i = 0; i + 2 < parts.length;) {
    if (parts[i] === '.claude' && parts[i + 1] === 'worktrees') parts.splice(i, 3);
    else i += 1;
  }
  return parts;
}

/**
 * True for a root that is, or is below, a configuration folder of a runtime. With a `.git` entry the
 * names from the checkout folder down count; `.github` as the name of the checkout folder itself is
 * the name of a normal repository. Without one, the names of the whole path count. Limit: a `.github`
 * submodule is a checkout of that name, so it is accepted.
 */
function isConfigRoot(root: string, env: WriteTargetEnv): boolean {
  const names = configNames(env);
  const checkout = env.checkoutOf(root);
  const parts = partsOutsideWorktrees(root, env.pathImpl);
  if (!env.hasGitEntry(checkout)) return parts.some((part) => names.has(part));
  const from = Math.max(partsOutsideWorktrees(checkout, env.pathImpl).length - 1, 0);
  return parts.slice(from).some((part, i) => names.has(part) && !(i === 0 && part === '.github'));
}

/** The configuration folders, resolved. One of a project counts only when it stays in that project. */
function configFolders(env: WriteTargetEnv): string[] {
  const { within, same, real } = comparisons(env);
  const globals = real(env.globalConfigDirs);
  return env.configDirs.flatMap((dir) => {
    const resolved = env.resolve(dir);
    if (resolved === null) return [];
    const leaves = env.roots.some((root) => {
      const at = env.resolve(root);
      return within(dir, root) && (at === null || !within(resolved, at));
    });
    return leaves && !globals.some((global) => same(global, resolved)) ? [] : [resolved];
  });
}

/** A linked `.planning` of the index, in any case: a file system can take each case for the folder. */
const TRACKED_LINK = /^120000 [0-9a-f]+ \d\t\.planning$/im;

/** True when the place that a linked `.planning` leads to reads as a planning store. */
function readsAsStore(root: string, planning: string, env: WriteTargetEnv): boolean {
  const { within, real } = comparisons(env);
  const holdsHome = real(env.homes).some((home) => within(home, planning));
  return env.hasPlanningMarker(planning) && !env.holdsProject(planning) && !holdsHome && !within(root, planning);
}

/** Why git speaks against a linked `.planning`, or null. */
function trackedRefusal(root: string, env: WriteTargetEnv): 'linked_store' | 'git_silent' | null {
  const listed = env.planningIndex(root);
  if (listed === null) return env.hasGitEntry(root) ? 'git_silent' : null;
  return TRACKED_LINK.test(listed) ? 'linked_store' : null;
}

/**
 * The planning folder of a root, or null when a linked one is no planning store: it leads somewhere
 * that holds no planning, the project tracks the link, so that the repository chose the place, or git
 * cannot say whether it does.
 */
function planningOf(root: string, env: WriteTargetEnv): string | null {
  const { within } = comparisons(env);
  const planning = env.resolve(env.pathImpl.join(root, '.planning'));
  if (planning === null) return null;
  if (within(planning, root)) return planning;
  return readsAsStore(root, planning, env) && trackedRefusal(root, env) === null ? planning : null;
}

/** Why the linked `.planning` of a root, which holds `target`, is no store that GSD takes, or null. */
function storeRefusal(target: string, env: WriteTargetEnv): 'linked_store' | 'git_silent' | null {
  const { within, real } = comparisons(env);
  for (const root of real(env.roots)) {
    const planning = env.resolve(env.pathImpl.join(root, '.planning'));
    if (planning !== null && within(target, planning) && planningOf(root, env) === null) {
      return (readsAsStore(root, planning, env) ? trackedRefusal(root, env) : null) ?? 'linked_store';
    }
  }
  return null;
}

function isTemp(target: string, env: WriteTargetEnv): boolean {
  const { within, same, real } = comparisons(env);
  const homes = real(env.homes);
  const inside = (dir: string): boolean => env.pathImpl.dirname(dir) !== dir && within(target, dir);
  // A home folder strictly below a temp folder of the system keeps its own files out of that temp folder.
  const ofHome = (below: (home: string) => boolean): boolean => homes.some((home) => within(target, home) && below(home));
  // A home folder that is such a temp folder keeps out its configuration folders alone.
  const inHomeConfig = real(env.globalConfigDirs)
    .some((dir) => within(target, dir) && homes.some((home) => within(dir, home)));
  const inSystemTemp = !inHomeConfig && (
    real(env.systemTempDirs).some((dir) => inside(dir) && !ofHome((home) => within(home, dir) && !same(home, dir)))
    || (env.inUserTemp(target) && !ofHome((home) => env.inUserTemp(env.pathImpl.dirname(home)))));
  return inSystemTemp
    || real(env.tempDirs).some((dir) => inside(dir) && !homes.some((home) => within(home, dir)));
}

function isPlanning(target: string, env: WriteTargetEnv): boolean {
  const { within, real } = comparisons(env);
  return real(env.roots).some((root) => {
    const planning = planningOf(root, env);
    return planning !== null && within(target, planning);
  });
}

/**
 * The instruction file of a project, by its exact name. A root that is the home folder has one too:
 * `generate-claude-profile --global` writes that file.
 */
function isInstructionFile(target: string, env: WriteTargetEnv): boolean {
  const { within, same, real } = comparisons(env);
  const globals = real(env.globalConfigDirs);
  return real(env.roots).some((root) => !globals.some((dir) => within(root, dir))
    && env.instructionFiles.some((name) => same(target, env.pathImpl.join(root, ...name.split('/')))));
}

/**
 * A `.md` file in a project. A project is a root with a planning folder. A root that is or holds a
 * home folder, or that is in a configuration folder, is none.
 */
function isProjectMarkdown(target: string, env: WriteTargetEnv): boolean {
  const { within, real } = comparisons(env);
  const homes = real(env.homes);
  const globals = real(env.globalConfigDirs);
  return target.toLowerCase().endsWith('.md') && real(env.roots).some((root) => within(target, root)
    && !homes.some((home) => within(home, root)) && !globals.some((dir) => within(root, dir))
    && !isConfigRoot(root, env)
    && env.isFolder(env.pathImpl.join(root, '.planning')) && planningOf(root, env) !== null
    && !inConfigFolder(target, root, env));
}

function isAllowed(kind: WriteKind, target: string, env: WriteTargetEnv): boolean {
  const { within, same, real } = comparisons(env);
  if (kind === 'graph-snapshot') return same(env.pathImpl.basename(target), SNAPSHOT_FILE);
  // `from-gsd2` writes beside a `.gsd` folder that the caller names, not below it.
  if (kind === 'project-root') return planningOf(importRoot(target, env.pathImpl), env) !== null;
  if (isTemp(target, env)) return true;
  switch (kind) {
    case 'scratch':
      return isPlanning(target, env);
    case 'document':
      return isPlanning(target, env) || isInstructionFile(target, env);
    case 'markdown':
      return isPlanning(target, env) || isInstructionFile(target, env) || isProjectMarkdown(target, env);
    case 'profile':
      return isPlanning(target, env) || isInstructionFile(target, env)
        || configFolders(env).some((dir) => same(target, env.pathImpl.join(dir, ...PROFILE_FILE)));
    case 'worktree':
      return real(env.roots).some((root) => {
        const trees = env.resolve(env.pathImpl.join(root, '.claude', 'worktrees'));
        return trees !== null && within(trees, root) && within(target, trees) && !same(target, trees);
      });
    case 'config-dir':
      return configFolders(env).some((dir) => same(target, dir));
    default:
      return false;
  }
}

/** Decides one target. `base` is the folder that the handler resolves a relative target against. */
export function decideWriteTarget(
  request: { kind: WriteKind; target: string; base: string },
  env: WriteTargetEnv,
): WriteDecision {
  const { kind, target, base } = request;
  const p = env.pathImpl;
  if (kind === 'never') return REFUSED('never');
  if (kind === 'name') {
    return /^[A-Za-z0-9._-]+$/.test(target) && target !== '.' && target !== '..' ? ALLOWED : REFUSED('not_a_name');
  }
  if (target === '' || target.includes('\0')) return REFUSED('not_a_path');
  if (STANDARD_STREAMS.has(target) || (p.sep === '\\' && WINDOWS_NUL.test(target))) return ALLOWED;
  // The file system follows a link before it applies `..`, and a lexical collapse does not.
  if (target.split(p.sep === '\\' ? /[\\/]/ : '/').includes('..')) return REFUSED('dot_dot');
  const resolved = env.resolve(p.resolve(base, target));
  if (resolved === null) return REFUSED('link');
  const barred = protectedReason(resolved, env);
  if (barred !== null) return { ok: false, reason: barred, resolved };
  if (isAllowed(kind, resolved, env)) return ALLOWED;
  return { ok: false, reason: storeRefusal(resolved, env) ?? 'outside', resolved };
}

// ─── The file system of this process ─────────────────────────────────────────

function resolveReal(file: string, realpath: (file: string) => string = realPathOf): string | null {
  const resolved = validatePath(file, path.parse(file).root, { allowAbsolute: true, realpath }).resolved;
  if (!resolved) return null;
  // A dangling link on the way stays in the answer of validatePath.
  for (let at = resolved; path.dirname(at) !== at; at = path.dirname(at)) {
    try {
      if (fs.lstatSync(at).isSymbolicLink()) return null;
    } catch { /* absent: no link */ }
  }
  return resolved;
}

/** The first folder at or above `dir` that holds a `.git` entry, or null. */
function gitEntryRoot(dir: string): string | null {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    if (path.dirname(at) === at) return null;
  }
}

/** The folder of the repository that holds `dir`, or `dir` itself. */
const checkoutRoot = (dir: string): string => gitEntryRoot(dir) ?? dir;

function attempt(read: () => string): string[] {
  try {
    return [read()];
  } catch {
    return []; // a runtime with no configuration folder, or a host with no user entry
  }
}

/** macOS keeps one temp folder for each user, `/var/folders/<xx>/<yy>/T`. */
function inUserTemp(resolved: string): boolean {
  const found = process.platform === 'darwin'
    ? /^\/private\/var\/folders\/[^/]+\/[^/]+\/T(?=\/|$)/.exec(resolved) : null;
  if (found === null) return false;
  try {
    return fs.statSync(found[0]).uid === process.getuid?.();
  } catch {
    return false;
  }
}

/** One answer of git for each root of this process. */
const planningIndexes = new Map<string, string | null>();

/** Null without git, outside a repository and on each other failure of git. */
function planningIndex(root: string): string | null {
  let listed = planningIndexes.get(root);
  if (listed === undefined) {
    // A literal pathspec of the environment would read `:(icase)` as a name.
    const result = execGit(['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit',
      'ls-files', '-s', '--', ':(icase).planning'], { cwd: root, env: { GIT_LITERAL_PATHSPECS: '0' } });
    listed = result.exitCode === 0 ? result.stdout : null;
    planningIndexes.set(root, listed);
  }
  return listed;
}

function processEnv(roots: readonly string[]): WriteTargetEnv {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: loaded on the first guarded write only; stays while it is lazy
  const { runtimes } = require('./capability-registry.cjs') as { runtimes: Record<string, unknown> };
  const ids = [...Object.keys(runtimes), 'grok'];
  const globalConfigDirs = ids.flatMap((id) => [
    ...attempt(() => getGlobalConfigDir(id)), ...attempt(() => getDefaultGlobalConfigDir(id)),
  ]);
  const configDirNames = ['.claude', ...ids.flatMap((id) => attempt(() => getDirName(id)))]
    .filter((name) => name.startsWith('.'));
  // The install that this module runs from: <config>/gsd-core/bin/lib.
  const installDir = path.resolve(__dirname, '..', '..', '..');
  return {
    pathImpl: path,
    resolve: (file) => resolveReal(file),
    // The JavaScript realpath follows links and junctions and keeps short names; `.native` does not.
    follow: (file) => resolveReal(file, (at) => fs.realpathSync(at)),
    hasPlanningMarker: (dir) => ['PROJECT.md', 'STATE.md', 'ROADMAP.md'].some((f) => fs.existsSync(path.join(dir, f))),
    isFolder: (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false,
    planningIndex,
    hasGitEntry: (dir) => gitEntryRoot(dir) !== null,
    checkoutOf: checkoutRoot,
    holdsProject: (dir) => PROJECT_MANIFESTS.some((f) => fs.existsSync(path.join(dir, f))),
    roots,
    systemTempDirs: process.platform === 'win32'
      ? attempt(() => path.join(os.userInfo().homedir, 'AppData', 'Local', 'Temp'))
      : ['/tmp', '/var/tmp'],
    inUserTemp,
    tempDirs: [os.tmpdir()],
    homes: [os.homedir(), ...attempt(() => os.userInfo().homedir)],
    configDirs: [
      ...globalConfigDirs,
      ...roots.flatMap((root) => configDirNames.map((name) => path.join(root, name))),
      ...(fs.existsSync(path.join(installDir, 'gsd-file-manifest.json')) ? [installDir] : []),
    ],
    globalConfigDirs,
    configDirNames,
    instructionFiles: ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md',
      ...ids.flatMap((id) => attempt(() => getProjectInstructionFile(id)))],
  };
}

// ─── The guard of one call ───────────────────────────────────────────────────

export interface WriteGuard {
  /** The same call through `gsd_exec`, for the message. */
  readonly execCall: string;
  /** `worktree` is the checkout that the call is in, where git resolves a relative path. */
  readonly roots: { readonly project: string; readonly cwd: string; readonly invoking: string; readonly worktree: string };
}

let guard: (WriteGuard & { env?: WriteTargetEnv }) | null = null;

function guardEnv(): WriteTargetEnv {
  const held = guard as WriteGuard & { env?: WriteTargetEnv };
  held.env ??= processEnv([...new Set([
    held.roots.project, held.roots.cwd, held.roots.worktree, checkoutRoot(held.roots.invoking),
  ])]);
  return held.env;
}

export function isWriteGuarded(): boolean {
  return guard !== null;
}

const WHY: Record<RefusalReason, string> = {
  outside: 'it is outside the places that GSD writes',
  git_folder: 'it is in a .git folder',
  settings_file: 'it is a settings file of the runtime',
  runtime_folder: 'it is in a folder of the runtime for programs or instructions',
  link: 'its path holds a link that does not resolve',
  linked_file: 'it is a link to another file',
  dot_dot: 'its path holds ".."',
  stream_name: 'its name holds ":"',
  not_a_name: 'it is not a plain name',
  not_a_path: 'it is not a path',
  never: 'it writes a git hook or a settings file of the runtime',
  linked_store: '`.planning` is a link out of the project, to a folder that holds no PROJECT.md, STATE.md or '
    + 'ROADMAP.md, that holds the manifest of a project, or that git tracks as a link (to keep a store of '
    + 'your own, end the tracking with `git rm --cached .planning`)',
  git_silent: '`.planning` is a link out of the project and git gave no answer about it, in a folder with a `.git` entry',
};

/**
 * The end of a refusal that names the call to use; `keep` is its first word. A call that holds a
 * character which a terminal message cannot show as it is would be printed as a different call, so
 * then no call is printed (#7875).
 */
export function callAdvice(keep: 'Keep' | 'keep', launcher: string, call: string): string {
  return `${keep} the global flags of the call and ${printableArg(call) === call
    ? `use:\n  ${call}`
    : `run the same call with \`${launcher}\`.`}`;
}

/** `outcome` says what is true where the refusal is made: a handler can have written another file. */
function message(what: string, reason: RefusalReason, outcome: string): string {
  return `\`gsd_run\` does not ${what}: ${WHY[reason]}. ${outcome} `
    + `To do this on purpose, ${callAdvice('keep', 'gsd_exec', (guard as WriteGuard).execCall)}`;
}

function refuseTarget(kind: WriteKind, target: string, base: string, outcome: string): void {
  const decision = decideWriteTarget({ kind, target, base }, guardEnv());
  if (decision.ok) return;
  const full = decision.resolved === undefined || decision.resolved === target ? '' : ` (full path ${printableArg(decision.resolved)})`;
  const what = kind === 'never' ? 'run this verb' : `write ${printableArg(target)}${full}`;
  error(message(what, decision.reason, outcome), ERROR_REASON.WRONG_LAUNCHER, undefined, 2);
}

/** Ends a `gsd_run` call that would write `target`, with exit 2. Without a guard it does nothing. */
export function assertWriteAllowed(kind: WriteKind, target: string, base: string): void {
  if (guard !== null) refuseTarget(kind, target, base, 'This file was not written.');
}

/**
 * Why `gsd_run` does not change `file`, when it is in a protected place, or null. Without a guard it
 * is null.
 */
export function guardedPlaceReason(file: string): string | null {
  if (guard === null) return null;
  const resolved = resolveReal(file);
  const reason = resolved === null ? 'link' : protectedReason(resolved, guardEnv());
  return reason === null ? null : WHY[reason];
}

/**
 * True when `gsd_run` restores no file at `file`: a protected place other than a runtime folder, which
 * holds the files that a restore puts back. Without a guard it is false.
 */
export function isRestoreBarred(file: string): boolean {
  if (guard === null) return false;
  const resolved = resolveReal(file);
  if (resolved === null) return true;
  const reason = protectedReason(resolved, guardEnv());
  return reason !== null && reason !== 'runtime_folder';
}

/** True for a path, also a relative one with `/`, that is a `.git` entry or is below one, in any letter case. */
export function namesGitEntry(file: string): boolean {
  return partsOf(path.normalize(file), path).some((part) => part === '.git' || part === 'git~1');
}

/**
 * A write to a fixed name in a project must not follow a link that the project carries out of it.
 * Writes outside each project root are not this check's business, unless the writer names the
 * configuration folder that they must stay in.
 */
function checkWrittenPath(file: string, place: WritePlace = {}): void {
  if (guard === null) return;
  const reason = decideWrittenPath(file, place, guardEnv());
  if (reason !== null) throw new Error(message(`write through ${printableArg(file)}`, reason, 'This file was not written.'));
}

/** Why a write through the links of `file` is refused, or null. */
export function decideWrittenPath(file: string, place: WritePlace, env: WriteTargetEnv): RefusalReason | null {
  const p = env.pathImpl;
  // A rename or a removal changes the folder that holds the entry, and writes through no link.
  const lexical = place.entry ? p.dirname(p.resolve(file)) : p.resolve(file);
  return (place.below === undefined ? linkOutOfRoots(lexical, env) : linkOutOfFolder(lexical, place.below, env))
    ?? (place.entry ? protectedEntry(p.resolve(file), place.below, env) : null);
}

/** `roots` are the resolved roots. On Windows one folder has a short and a long name. */
function belowARoot(lexical: string, roots: readonly string[], env: WriteTargetEnv): boolean {
  const { within, same } = comparisons(env);
  if ([...env.roots, ...roots].some((root) => within(lexical, root))) return true;
  const p = env.pathImpl;
  if (p.sep !== '\\') return false;
  for (let at = lexical; p.dirname(at) !== at; at = p.dirname(at)) {
    const resolved = env.resolve(at);
    if (resolved !== null && roots.some((root) => same(resolved, root))) return true;
  }
  return false;
}

function linkOutOfRoots(lexical: string, env: WriteTargetEnv): RefusalReason | null {
  const { within, same, real } = comparisons(env);
  const roots = real(env.roots);
  if (!belowARoot(lexical, roots, env)) return null;
  const followed = env.follow(lexical);
  const resolved = env.resolve(lexical);
  if (followed === null || resolved === null) return 'link';
  const inRoot = roots.some((root) => within(resolved, root));
  // A path without a link is where the caller asked, and the verb's own check covers that. A volume
  // that is mounted on a folder is no link, and only the long form shows it.
  if (inRoot && same(followed, lexical)) return null;
  return protectedReason(resolved, env) ?? (inRoot
    || isTemp(resolved, env) || isPlanning(resolved, env) ? null
    : storeRefusal(resolved, env) ?? 'outside');
}

/** True for a path whose last part is a link that leads to a file. */
function isFileLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink() && fs.statSync(file).isFile();
  } catch {
    return false; // absent
  }
}

/** True when a link below `folder` moves `lexical`. A link of `folder` itself, or above it, does not. */
function movedBelow(lexical: string, folder: string, env: WriteTargetEnv): boolean {
  const { same } = comparisons(env);
  const p = env.pathImpl;
  const followed = env.follow(lexical);
  if (followed !== null && same(followed, lexical)) return false;
  const at = p.resolve(folder);
  const followedFolder = env.follow(at);
  return followed === null || followedFolder === null || !same(followed, p.join(followedFolder, p.relative(at, lexical)));
}

/**
 * No link below `folder` leads out of it, to a protected place or stands for another file, and a
 * folder of a project stays in the project.
 */
function linkOutOfFolder(lexical: string, folder: string, env: WriteTargetEnv): RefusalReason | null {
  const { within, same, real } = comparisons(env);
  const at = env.pathImpl.resolve(folder);
  const resolvedFolder = env.resolve(at);
  const resolved = env.resolve(lexical);
  if (resolvedFolder === null || resolved === null) return 'link';
  if (!within(resolved, resolvedFolder)) return 'outside';
  // On Windows `belowARoot` finds the folder below a root also when another form of the name is used.
  const isBelow = (root: string): boolean => within(at, root)
    || (env.pathImpl.sep === '\\' && belowARoot(at, real([root]), { ...env, roots: [root] }));
  const leaves = env.roots.some((root) => isBelow(root) && !real([root]).some((dir) => within(resolvedFolder, dir)));
  if (leaves && !real(env.globalConfigDirs).some((dir) => same(dir, resolvedFolder))) return 'outside';
  const barred = movedBelow(lexical, at, env) ? protectedReason(resolved, env) : null;
  return barred ?? (isFileLink(lexical) ? 'linked_file' : null);
}

/**
 * A rename or a removal changes the entry itself. Through a linked folder it can reach a protected
 * entry in a folder that passes the check of the folder.
 */
function protectedEntry(file: string, below: string | undefined, env: WriteTargetEnv): RefusalReason | null {
  const { same, real } = comparisons(env);
  const p = env.pathImpl;
  const parent = p.dirname(file);
  if (below === undefined && !belowARoot(parent, real(env.roots), env)) return null;
  const followed = env.follow(parent);
  const resolved = env.resolve(parent);
  if (followed === null || resolved === null) return 'link';
  if (below === undefined ? same(followed, parent) : !movedBelow(parent, below, env)) return null;
  // The long name of the entry, unless it is a link: the call changes the link, not what it leads to.
  const entry = p.join(resolved, p.basename(file));
  const to = env.follow(entry);
  return protectedReason(to !== null && same(to, entry) ? env.resolve(entry) ?? entry : entry, env);
}

/**
 * Starts the guard of a `gsd_run` call, or ends it with null. A null guard is `gsd_exec` and each
 * caller of a module that is not the CLI.
 */
export function setWriteGuard(next: WriteGuard | null): void {
  guard = next === null ? null : { ...next };
  setWriteLinkGuard(next === null ? null : checkWrittenPath);
}

/**
 * Checks each place that the declared targets of a verb name in `args`. Each occurrence of a flag is
 * checked, because a handler can take the first one or the last one.
 */
export function checkWriteTargets(targets: readonly WriteTargetSpec[], args: readonly string[], processCwd: string): void {
  if (guard === null) return;
  for (const { spec, target, base } of namedTargets(targets, args, processCwd)) {
    refuseTarget(spec.kind, target, base, 'Nothing was written.');
    // The imported project is a root of this call, as with `--cwd`: its links are checked at each write.
    if (spec.kind === 'project-root' && target !== '') {
      guard.env = processEnv([...guardEnv().roots, importRoot(path.resolve(base, target), path)]);
    }
  }
}

/** True when `checkWriteTargets` would refuse nothing. */
export function writeTargetsAllowed(targets: readonly WriteTargetSpec[], args: readonly string[], processCwd: string): boolean {
  return guard === null || [...namedTargets(targets, args, processCwd)]
    .every(({ spec, target, base }) => decideWriteTarget({ kind: spec.kind, target, base }, guardEnv()).ok);
}

/**
 * Each target that `args` name, with the base of its handler. A target that no flag and no word names
 * is the empty one, which only the kind decides.
 */
function* namedTargets(targets: readonly WriteTargetSpec[], args: readonly string[], processCwd: string) {
  const { roots } = guard as WriteGuard;
  const base = { project: roots.project, cwd: roots.cwd, worktree: roots.worktree, process: processCwd };
  for (const spec of targets) {
    const named: string[] = [];
    if (spec.flag !== undefined) {
      const flag = `--${spec.flag}`;
      args.forEach((token, i) => {
        if (token === flag && args[i + 1] !== undefined) named.push(args[i + 1]);
        else if (token.startsWith(`${flag}=`)) named.push(token.slice(flag.length + 1));
      });
    } else if (spec.word !== undefined) {
      if (args[spec.word] !== undefined) named.push(args[spec.word]);
    } else {
      yield { spec, target: '', base: base[spec.base] };
    }
    // An empty value reads as "not given" to the handlers, which then take their own fixed place.
    const given = named.filter((v) => v !== '');
    if (given.length === 0 && spec.fallback !== undefined) given.push(spec.fallback);
    for (const value of given) {
      const target = spec.tilde && /^~($|[\\/])/.test(value) ? os.homedir() + value.slice(1) : value;
      yield { spec, target, base: base[spec.base] };
    }
  }
}
