'use strict';

/**
 * Install File Plan Module (ADR-4909 D3, #7472).
 *
 * Lists the files an install writes, section by section, and applies the `copy`
 * entries of a section. `createInstallPlan` is the concatenation of `planSection`
 * over `INSTALL_SECTIONS`, and the installer calls the same planners at the point
 * where each section is written, so the list and the install cannot disagree.
 *
 * Planning reads the package source only, never the install target: an entry
 * whose writing depends on the target's state names that state in `condition`.
 * The plan never holds content; an entry names its transform and the caller
 * supplies the function. Staged artifact kinds stay planned by
 * `createRuntimeArtifactInstallPlan`.
 */

const _require: NodeRequire = require;
const fs = _require('node:fs') as typeof import('node:fs');
const path = _require('node:path') as typeof import('node:path');
const { assertDestWithinConfigHome } = _require('./runtime-artifact-install-plan.cjs') as {
  assertDestWithinConfigHome: (configDir: string, destSubpath: string) => string;
};

const { hostBehaviorsFor, runtimeFlags } = _require('./runtime-name-policy.cjs') as typeof import('./runtime-name-policy.cjs');
const { resolveInstallPlan } = _require('./runtime-config-adapter-registry.cjs') as {
  resolveInstallPlan: (runtime: string) => { hooksSurface?: string };
};

import { isGlobalScope, type InstallScope } from './install-scope.cjs';

const INSTALL_SECTIONS = [
  'payload',
  'source-marker',
  'artifact-kinds',
  'native-plugin',
  'command-bodies',
  'shared-manifests',
  'version-files',
  'shared-hooks',
  'hooks-lib',
  'commonjs-marker',
  'scripts',
  'codex',
  'runtime-config',
  'install-manifest',
  'profile-marker',
] as const;

type SectionId = (typeof INSTALL_SECTIONS)[number];
type PlanRoot = 'config' | 'skills-home' | 'hooks-home' | 'project' | 'user-store';
type TransformId = 'none' | 'spec-tree' | 'command' | 'hook-script' | 'version-stamp' | 'staged';

interface PlannedFile {
  section: SectionId;
  dest: string;
  root: PlanRoot;
  /** `merge` = the user may own the file, GSD writes its part. */
  mode: 'copy' | 'generate' | 'merge';
  /** `copy` only. */
  source?: string;
  transform?: TransformId;
  executable?: boolean;
  /** Named state of the target that decides whether the entry is written. */
  condition?: string;
}

interface PlanContext {
  runtime: string;
  scope: InstallScope;
  configDir: string;
  /** The package root the install copies from. */
  packageRoot: string;
  projectDir?: string;
  homeDir?: string;
  /** A runtime's own hook root outside the config dir (Kimi). */
  hooksHomeDir?: string;
  profile?: string;
  /** The runtime renames a command body's `.md` to `.toml` (no runtime does today, #1928). */
  commandTomlRename?: boolean;
}

type Transform = (content: string, file: PlannedFile) => string | null;

interface ApplyOptions {
  /** Every destination must be a strict subpath of this directory. */
  rootDir: string;
  /** A transform returns the text to write, or null to copy the source verbatim. */
  transforms?: Partial<Record<TransformId, Transform>>;
  /**
   * Set for a section that refuses an untrusted symlink between `rootDir` and a
   * destination; it builds that section's message. Unset = the section has no such
   * check today.
   */
  symlinkRefusal?: (destDir: string, installRoot: string) => string;
  /** #3333: a source listed by the plan may vanish before it is read. */
  skipVanishedSource?: boolean;
}

type Planner = (ctx: PlanContext) => PlannedFile[];

const SHARED_PAYLOAD_FILES = [
  'model-catalog.json',
  'config-defaults.manifest.json',
  'config-schema.manifest.json',
  'runtime-aliases.manifest.json',
];

/**
 * A content tree (`gsd-core/`, command bodies) mirrored under `destDir`. `dirs` lists every
 * sub-directory, so an empty source directory is still created.
 */
function planSpecTree(
  srcDir: string,
  destDir: string,
  section: SectionId,
  opts: { commandTomlRename?: boolean } = {},
): { files: PlannedFile[]; dirs: string[] } {
  const files: PlannedFile[] = [];
  const dirs: string[] = [];
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const source = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      const sub = planSpecTree(source, dest, section, opts);
      dirs.push(dest, ...sub.dirs);
      files.push(...sub.files);
      continue;
    }
    // #3333: the file readdirSync named can vanish before this check (a concurrent
    // process writing inside this same real directory). Benign: skip it.
    if (!fs.existsSync(source)) continue;
    const rewritten = entry.name.endsWith('.md') || entry.name.endsWith('.cjs') || entry.name.endsWith('.js');
    files.push({
      section,
      root: 'config',
      mode: 'copy',
      source,
      dest: opts.commandTomlRename && entry.name.endsWith('.md') ? dest.replace(/\.md$/, '.toml') : dest,
      transform: rewritten ? 'spec-tree' : 'none',
    });
  }
  return { files, dirs };
}

/** A single verbatim copy, or nothing when the package does not ship the source. */
function plannedCopy(section: SectionId, source: string, dest: string): PlannedFile[] {
  if (!fs.existsSync(source)) return [];
  return [{ section, root: 'config', mode: 'copy', source, dest, transform: 'none' }];
}

// The hooks/lib/ helpers GSD installs; uninstall and the manifest manage the same list.
const GSD_HOOK_LIB_FILES = ['git-cmd.js', 'gsd-graphify-rebuild.sh', 'cursor-workspace.js', 'injection-patterns.js', 'invisible-chars.js'];

/**
 * Directory name GSD stages its shared hook bundle under, inside a runtime's
 * install root. Defaults to 'hooks' — the name every runtime used before #3023.
 *
 * pi (pi.dev) reserves `hooks/` as its own now-deprecated extension location and
 * prints a migration warning on every startup when one exists, so pi overrides
 * this via hostBehaviors.sharedHooksDirName. Following pi's advised remediation
 * (move it into extensions/) would break the adapter's path resolution AND expose
 * GSD's .js helpers to pi's extension auto-discovery, so the bundle is renamed in
 * place instead — same depth, so every `__dirname/..`-relative resolution inside
 * the bundle (e.g. hooks/gsd-context-monitor.js reaching ../gsd-core/bin/) keeps
 * working.
 */
const SHARED_HOOKS_DIR_DEFAULT = 'hooks';

/**
 * Resolve a runtime's shared-hooks directory name from its descriptor.
 *
 * The value is a single path SEGMENT, joined onto a user's config root, written
 * to and recursively read: anything but a plain, non-empty, separator-free,
 * non-dot segment falls back to the default, so a descriptor typo never writes
 * outside the install root. All-dot names, a trailing dot or space (Windows
 * strips it) and Windows device names are rejected on every platform, so the
 * install and its fixtures cannot disagree across platforms.
 */
function resolveSharedHooksDirName(runtime: string): string {
  const raw: unknown = hostBehaviorsFor(runtime).sharedHooksDirName;
  if (typeof raw !== 'string') return SHARED_HOOKS_DIR_DEFAULT;
  const name = raw.trim();
  if (name === '') return SHARED_HOOKS_DIR_DEFAULT;
  if (name === '.' || name === '..') return SHARED_HOOKS_DIR_DEFAULT;
  // All-dot or dot+whitespace segments ('...', '. .') are not meaningful
  // directory names and are almost certainly a descriptor typo.
  if (name.replace(/[.\s]/g, '') === '') return SHARED_HOOKS_DIR_DEFAULT;
  // Windows silently strips a trailing dot or space at creation time, so the
  // directory the installer creates would not match the name the adapter
  // probes for — a split-brain that only reproduces off-Linux.
  if (/[. ]$/.test(name)) return SHARED_HOOKS_DIR_DEFAULT;
  // Windows reserved device names cannot exist as directories.
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(name)) return SHARED_HOOKS_DIR_DEFAULT;
  if (name.includes('/') || name.includes('\\')) return SHARED_HOOKS_DIR_DEFAULT;
  // Belt-and-braces: reject anything path.basename() would reduce, and any
  // Windows drive/UNC-flavoured value.
  if (path.basename(name) !== name) return SHARED_HOOKS_DIR_DEFAULT;
  if (path.isAbsolute(name)) return SHARED_HOOKS_DIR_DEFAULT;
  if (name.includes('\0')) return SHARED_HOOKS_DIR_DEFAULT;
  return name;
}

/** One hook-tree entry: `.sh` is version-stamped and made executable, the rest is verbatim. */
function hookTreeFile(section: SectionId, root: PlanRoot, source: string, dest: string): PlannedFile {
  const file: PlannedFile = { section, root, mode: 'copy', source, dest, transform: 'none' };
  if (source.endsWith('.sh')) return { ...file, transform: 'version-stamp', executable: true };
  return file;
}

/** The `hooks/dist/` bundle under `destRootDir`; one level of sub-directories (#3579). */
function planHooksBundle(destRootDir: string, ctx: PlanContext): { files: PlannedFile[]; dirs: string[] } {
  const files: PlannedFile[] = [];
  const dirs: string[] = [];
  const hooksSrc = path.join(ctx.packageRoot, 'hooks', 'dist');
  if (!fs.existsSync(hooksSrc)) return { files, dirs };
  const root: PlanRoot = destRootDir === ctx.configDir ? 'config' : 'hooks-home';
  const hooksDest = path.join(destRootDir, resolveSharedHooksDirName(ctx.runtime));
  for (const entry of fs.readdirSync(hooksSrc)) {
    const source = path.join(hooksSrc, entry);
    if (fs.statSync(source).isFile()) {
      const file = hookTreeFile('shared-hooks', root, source, path.join(hooksDest, entry));
      files.push(entry.endsWith('.js') || entry.endsWith('.cjs')
        ? { ...file, transform: 'hook-script', executable: true }
        : file);
    } else if (fs.statSync(source).isDirectory()) {
      const subDest = path.join(hooksDest, entry);
      dirs.push(subDest);
      for (const subEntry of fs.readdirSync(source)) {
        const subSource = path.join(source, subEntry);
        if (!fs.statSync(subSource).isFile()) continue;
        files.push(hookTreeFile('shared-hooks', root, subSource, path.join(subDest, subEntry)));
      }
    }
  }
  return { files, dirs };
}

/** `hooks/lib/` under `destRootDir`. The allowlist restricts the top level only; symlinks are skipped. */
function planHooksLib(destRootDir: string, ctx: PlanContext): { files: PlannedFile[]; dirs: string[] } {
  const files: PlannedFile[] = [];
  const dirs: string[] = [];
  const libSrc = path.join(ctx.packageRoot, 'hooks', 'lib');
  if (!fs.existsSync(libSrc)) return { files, dirs };
  const root: PlanRoot = destRootDir === ctx.configDir ? 'config' : 'hooks-home';
  const walk = (srcDir: string, destDir: string, allowed: Set<string> | null): void => {
    for (const entry of fs.readdirSync(srcDir)) {
      if (allowed && !allowed.has(entry)) continue;
      const source = path.join(srcDir, entry);
      const dest = path.join(destDir, entry);
      let stat;
      try { stat = fs.lstatSync(source); } catch { continue; }
      if (stat.isSymbolicLink()) continue; // defense-in-depth
      if (stat.isDirectory()) {
        dirs.push(dest);
        walk(source, dest, null);
        continue;
      }
      const file = hookTreeFile('hooks-lib', root, source, dest);
      files.push(entry.endsWith('.js') ? { ...file, executable: true } : file);
    }
  };
  walk(libSrc, path.join(destRootDir, resolveSharedHooksDirName(ctx.runtime), 'lib'), new Set(GSD_HOOK_LIB_FILES));
  return { files, dirs };
}

/** #2544: the marker that pins the staged hook scripts to CommonJS, inside GSD's own directory. */
function planCommonJsMarker(destRootDir: string, ctx: PlanContext): PlannedFile {
  return {
    section: 'commonjs-marker',
    root: destRootDir === ctx.configDir ? 'config' : 'hooks-home',
    mode: 'merge',
    dest: path.join(destRootDir, resolveSharedHooksDirName(ctx.runtime), 'package.json'),
    condition: 'hooks-staged-and-marker-not-foreign',
  };
}

/** The roots that receive the shared hook bundle: the config dir, and Kimi's own hook root. */
function sharedHookRoots(ctx: PlanContext): string[] {
  const roots: string[] = [];
  // Codex stages its own hook files; the other exclusions are descriptor-driven.
  if (!runtimeFlags(ctx.runtime).isCodex && hostBehaviorsFor(ctx.runtime).skipSharedHooksInstall !== true) {
    roots.push(ctx.configDir);
  }
  if (isGlobalScope(ctx.scope) && resolveInstallPlan(ctx.runtime).hooksSurface === 'kimi-hooks-toml') {
    if (ctx.hooksHomeDir === undefined) {
      throw new Error(`install plan: "${ctx.runtime}" needs hooksHomeDir for its own hook root`);
    }
    roots.push(ctx.hooksHomeDir);
  }
  return roots;
}

/** The files of a directory, one level, mirrored under `destDir`. */
function planFlatDir(section: SectionId, srcDir: string, destDir: string): PlannedFile[] {
  return fs.readdirSync(srcDir).flatMap((entry) => {
    const source = path.join(srcDir, entry);
    return fs.statSync(source).isFile() ? plannedCopy(section, source, path.join(destDir, entry)) : [];
  });
}

/** scripts/ the installed runtime requires at load time (#935, #1223, #1920). */
function planScripts(ctx: PlanContext): {
  changeset: PlannedFile[];
  lib: PlannedFile[];
  fixSlash: PlannedFile[];
  generators: PlannedFile[];
} {
  const scriptsSrc = path.join(ctx.packageRoot, 'scripts');
  const scriptsDest = path.join(ctx.configDir, 'scripts');
  const changesetSrc = path.join(scriptsSrc, 'changeset');
  const libSrc = path.join(scriptsSrc, 'lib');
  const hasChangeset = fs.existsSync(changesetSrc);
  const single = (name: string): PlannedFile[] =>
    plannedCopy('scripts', path.join(scriptsSrc, name), path.join(scriptsDest, name));
  return {
    changeset: hasChangeset ? planFlatDir('scripts', changesetSrc, path.join(scriptsDest, 'changeset')) : [],
    // scripts/lib/ serves the changeset CLI, so it is installed only along with it.
    lib: hasChangeset && fs.existsSync(libSrc) ? planFlatDir('scripts', libSrc, path.join(scriptsDest, 'lib')) : [],
    fixSlash: single('fix-slash-commands.cjs'),
    generators: ['gen-capability-registry.cjs', 'gen-loop-host-contract.cjs'].flatMap(single),
  };
}

const PLANNERS: Partial<Record<SectionId, Planner>> = {
  'shared-hooks': (ctx) => sharedHookRoots(ctx).flatMap((root) => planHooksBundle(root, ctx).files),

  'hooks-lib': (ctx) => sharedHookRoots(ctx).flatMap((root) => planHooksLib(root, ctx).files),

  'commonjs-marker': (ctx) => sharedHookRoots(ctx)
    .filter((root) => planHooksBundle(root, ctx).files.length > 0 || planHooksLib(root, ctx).files.length > 0)
    .map((root) => planCommonJsMarker(root, ctx)),

  scripts: (ctx) => Object.values(planScripts(ctx)).flat(),

  payload: (ctx) =>
    planSpecTree(path.join(ctx.packageRoot, 'gsd-core'), path.join(ctx.configDir, 'gsd-core'), 'payload').files,

  'source-marker': (ctx) => {
    const marker: unknown = hostBehaviorsFor(ctx.runtime).sourceMarkerFile;
    if (typeof marker !== 'string' || marker === '' || !isGlobalScope(ctx.scope)) return [];
    if (!fs.existsSync(path.join(ctx.packageRoot, 'commands', 'gsd'))) return [];
    return [{ section: 'source-marker', root: 'config', mode: 'generate', dest: path.join(ctx.configDir, marker) }];
  },

  'command-bodies': (ctx) => {
    if (!hostBehaviorsFor(ctx.runtime).installsCommandBodiesForWorkflowDelegation || isGlobalScope(ctx.scope)) return [];
    const source = path.join(ctx.packageRoot, 'commands', 'gsd');
    if (!fs.existsSync(source)) return [];
    return planSpecTree(source, path.join(ctx.configDir, 'gsd-core', 'commands', 'gsd'), 'command-bodies', ctx).files;
  },

  'shared-manifests': (ctx) =>
    SHARED_PAYLOAD_FILES.flatMap((fileName) => plannedCopy(
      'shared-manifests',
      path.join(ctx.packageRoot, 'gsd-core', 'bin', 'shared', fileName),
      path.join(ctx.configDir, 'gsd-core', 'bin', 'shared', fileName),
    )),

  'version-files': (ctx) => [
    ...plannedCopy(
      'version-files',
      path.join(ctx.packageRoot, 'CHANGELOG.md'),
      path.join(ctx.configDir, 'gsd-core', 'CHANGELOG.md'),
    ),
    ...['VERSION', '.gsd-runtime'].map((fileName): PlannedFile => ({
      section: 'version-files',
      root: 'config',
      mode: 'generate',
      dest: path.join(ctx.configDir, 'gsd-core', fileName),
    })),
  ],
};

function planSection(id: SectionId, ctx: PlanContext): PlannedFile[] {
  // A deferred local install (Kimi) writes nothing.
  if (hostBehaviorsFor(ctx.runtime).localInstallDeferred && !isGlobalScope(ctx.scope)) return [];
  const planner = PLANNERS[id];
  return planner ? planner(ctx) : [];
}

function createInstallPlan(ctx: PlanContext): { files: PlannedFile[]; cleanupDirs: string[] } {
  return { files: INSTALL_SECTIONS.flatMap((id) => planSection(id, ctx)), cleanupDirs: [] };
}

function refuseUntrustedSymlink(dest: string, opts: ApplyOptions): void {
  if (!opts.symlinkRefusal) return;
  // Required here, not at load: install-engine sits above the plan modules.
  const { hasExistingSymlinkBetween, isSymlinkedDestOptIn } = _require('./install-engine.cjs') as {
    hasExistingSymlinkBetween: (root: string, fullPath: string, options?: { allowOptInFollow?: boolean }) => boolean;
    isSymlinkedDestOptIn: () => boolean;
  };
  // #2393: honor GSD_ALLOW_SYMLINKED_DEST for intentional user-owned symlink layouts.
  if (hasExistingSymlinkBetween(path.resolve(opts.rootDir), dest, { allowOptInFollow: isSymlinkedDestOptIn() })) {
    throw new Error(opts.symlinkRefusal(path.dirname(dest), opts.rootDir));
  }
}

function applyPlannedFiles(files: PlannedFile[], opts: ApplyOptions): void {
  for (const file of files) {
    if (file.mode !== 'copy' || file.source === undefined) {
      throw new Error(`applyPlannedFiles: "${file.dest}" is not a copy entry`);
    }
    // ADR-1239 Phase B write-confinement, per entry.
    const dest = assertDestWithinConfigHome(opts.rootDir, file.dest);
    refuseUntrustedSymlink(dest, opts);
    // #3333: a filesystem is not transactional — a file named by a listing can
    // vanish before this read. Skip it, never crash the whole install.
    if (opts.skipVanishedSource && !fs.existsSync(file.source)) continue;

    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let content: string | null = null;
    if (file.transform !== undefined && file.transform !== 'none') {
      const transform = opts.transforms?.[file.transform];
      if (!transform) throw new Error(`applyPlannedFiles: no "${file.transform}" transform for "${file.dest}"`);
      content = transform(fs.readFileSync(file.source, 'utf8'), file);
    }
    if (content === null) fs.copyFileSync(file.source, dest);
    else fs.writeFileSync(dest, content);
    if (file.executable) {
      try { fs.chmodSync(dest, 0o755); } catch { /* Windows doesn't support chmod */ }
    }
  }
}

export = {
  INSTALL_SECTIONS,
  SHARED_PAYLOAD_FILES,
  GSD_HOOK_LIB_FILES,
  SHARED_HOOKS_DIR_DEFAULT,
  resolveSharedHooksDirName,
  planSpecTree,
  planHooksBundle,
  planHooksLib,
  planCommonJsMarker,
  planScripts,
  planSection,
  createInstallPlan,
  applyPlannedFiles,
};
