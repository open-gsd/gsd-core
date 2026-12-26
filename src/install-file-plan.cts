'use strict';

/**
 * Install File Plan Module (ADR-4909 D3, #7472).
 *
 * Lists the files an install writes, section by section, and applies the `copy` entries.
 * `createInstallPlan` concatenates `planSection` over `INSTALL_SECTIONS`, and the installer
 * calls the same planners where it writes each section, so list and install cannot disagree.
 *
 * Planning never reads the install target: an entry that depends on its state names it in
 * `condition`. It reads the package source, the GSD defaults' model overrides and the
 * installed capability skills. An entry names a transform, never content. Staged artifact
 * kinds stay planned by `createRuntimeArtifactInstallPlan`.
 *
 * Writes outside the plan: installer migrations with their journal and lock, backups,
 * rollback snapshots, staging and recovery, temp files, in-place rewrites.
 */

const _require: NodeRequire = require;
const fs = _require('node:fs') as typeof import('node:fs');
const path = _require('node:path') as typeof import('node:path');
const os = _require('node:os') as typeof import('node:os');
const {
  assertDestWithinConfigHome,
  createRuntimeArtifactInstallPlan,
  isLegacyFlatLocalInstall,
  requiredRuntimeSurfaceSources,
  shouldInstallCombinedFamily,
  shouldInstallStandaloneAgents,
} = _require('./runtime-artifact-install-plan.cjs') as {
  isLegacyFlatLocalInstall: (behaviors: { localInstallStyle?: string }, scope: string) => boolean;
  shouldInstallStandaloneAgents: (pluginOnlyInstall: boolean, skillsRuntime: boolean) => boolean;
  assertDestWithinConfigHome: (configDir: string, destSubpath: string) => string;
  createRuntimeArtifactInstallPlan: (args: Record<string, unknown>) =>
    | { ok: true; plan: { items: { kind: string; sourceDir: string; destDir: string }[]; cleanupDirs: string[] } }
    | { ok: false; message: string; cleanupDirs: string[] };
  requiredRuntimeSurfaceSources: (layout: { kinds: ArtifactKind[] }, scope: string) => Set<'commands' | 'agents'>;
  shouldInstallCombinedFamily: (behaviors: { combinedFamilyInstall?: boolean }) => boolean;
};
const runtimeArtifactLayout = _require('./runtime-artifact-layout.cjs') as {
  resolveRuntimeArtifactLayout: (
    runtime: string, configDir: string, scope: string, capabilityRegistry?: unknown,
  ) => { kinds: ArtifactKind[] };
  isNamespacedByDir: (kind: string, destSubpath: string, prefix: string) => boolean;
  composeCommandFilename: (namespacedByDir: boolean, prefix: string, stem: string) => string;
};
const installProfiles = _require('./install-profiles.cjs') as {
  resolveInstallProfile: (opts: { profileName: string; manifest: unknown; registry?: unknown }) => ResolvedProfile;
  loadSkillsManifest: (commandsDir: string) => unknown;
  stageSkillsForProfile: (commandsDir: string, resolvedProfile: ResolvedProfile) => string;
  stageAgentsForProfile: (agentsDir: string, resolvedProfile: ResolvedProfile) => string;
  capabilityClusterStems: (registry: unknown) => Set<string>;
  readInstalledCapabilitySkill: (stem: string, registry: unknown) => { capId: string; content: string } | null;
  CAPABILITY_SKILL_MARKER: string;
};
const { isPathConfined } = _require('./external-descriptor-trust.cjs') as {
  isPathConfined: (target: string, root: string) => boolean;
};
const { installFs } = _require('./install-fs-adapter.cjs') as {
  installFs: () => ApplyFs & {
    readdirSync(p: string, opts: { withFileTypes: true }): DirEntry[];
    lstatSync(p: string): { isSymbolicLink(): boolean };
  };
};

const { hostBehaviorsFor, runtimeFlags } = _require('./runtime-name-policy.cjs') as typeof import('./runtime-name-policy.cjs');
const { resolveInstallPlan } = _require('./runtime-config-adapter-registry.cjs') as {
  resolveInstallPlan: (runtime: string) => {
    hooksSurface?: string;
    installSurface?: string;
    writesSharedSettings?: boolean;
    finishPermissionWriter?: string | null;
  };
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
  /** Where `.gsd/defaults.json` lives (`GSD_HOME`, else `homeDir`). */
  gsdHomeDir?: string;
  profile?: string;
  /** The runtime renames a command body's `.md` to `.toml` (no runtime does today, #1928). */
  commandTomlRename?: boolean;
  /** The install's resolved profile; without it `profile` is resolved. */
  resolvedProfile?: ResolvedProfile;
  capabilityRegistry?: unknown;
}

interface ResolvedProfile {
  skills: Set<string> | '*';
  agents: Set<string>;
  name: string;
}

interface Tree {
  source: string;
  dest: string;
}

interface ArtifactKind {
  kind: string;
  destSubpath: string;
  prefix: string;
  home?: string;
}

/** The part of `installFs()` a copy needs. */
interface ApplyFs {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): unknown;
  readFileSync(p: string, encoding: BufferEncoding): string;
  writeFileSync(p: string, data: string): void;
  copyFileSync(src: string, dest: string): void;
  cpSync(src: string, dest: string, opts?: { recursive?: boolean }): void;
  chmodSync?(p: string, mode: number): void;
}

interface DirEntry {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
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
  /** The filesystem the copy goes through; the engine passes its `installFs()` adapter. */
  fs?: ApplyFs;
  /**
   * Whole directories that hold every one of `files`: each is copied with one recursive
   * `cpSync`, which keeps its refusals (a file entry over a directory, or the reverse).
   */
  trees?: Tree[];
}

type Planner = (ctx: PlanContext, cleanupDirs?: string[]) => PlannedFile[];

const SHARED_PAYLOAD_FILES = [
  'model-catalog.json',
  'config-defaults.manifest.json',
  'config-schema.manifest.json',
  'runtime-aliases.manifest.json',
];

/** The runtimes whose installer rewrites `.js`/`.cjs` text; every other copies scripts verbatim. */
const SCRIPT_CONVERTING_RUNTIMES: ReadonlySet<string> = new Set([
  'antigravity', 'cline', 'copilot', 'cursor', 'hermes', 'qwen', 'trae', 'windsurf',
]);

/**
 * A content tree (`gsd-core/`, command bodies) mirrored under `destDir`. `dirs` lists every
 * sub-directory, so an empty source directory is still created. Without `runtime`, scripts
 * count as rewritten.
 */
function planSpecTree(
  srcDir: string,
  destDir: string,
  section: SectionId,
  opts: { commandTomlRename?: boolean; runtime?: string } = {},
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
    const script = entry.name.endsWith('.cjs') || entry.name.endsWith('.js');
    const rewritten = entry.name.endsWith('.md')
      || (script && (opts.runtime === undefined || SCRIPT_CONVERTING_RUNTIMES.has(opts.runtime)));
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

// Top-level scripts/ files that gsd-tools requires: the capability generators (#1920)
// and the external-job scheduler adapter (#7282). bin/install.js installs this same list.
const GSD_SCRIPTS_TOP_FILES = ['gen-capability-registry.cjs', 'gen-loop-host-contract.cjs', 'slurm-adapter.cjs'];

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
    generators: GSD_SCRIPTS_TOP_FILES.flatMap(single),
  };
}

/** Every file below `dir`, listed through `installFs()` (staged trees are destination-side IO). */
function stagedEntries(dir: string): DirEntry[] {
  return installFs().readdirSync(dir, { withFileTypes: true });
}

function artifactEntry(root: PlanRoot, source: string, dest: string): PlannedFile {
  return { section: 'artifact-kinds', root, mode: 'copy', source, dest, transform: 'staged' };
}

function walkStaged(root: PlanRoot, srcDir: string, destDir: string): PlannedFile[] {
  return stagedEntries(srcDir).flatMap((entry) => {
    const source = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    return entry.isDirectory() ? walkStaged(root, source, dest) : [artifactEntry(root, source, dest)];
  });
}

/**
 * The files one staged artifact kind writes under `destDir`, with the file names each
 * kind gives them. `trees` is set for the kinds that are copied as whole directories.
 */
function planStagedKind(
  stagedDir: string,
  destDir: string,
  kind: ArtifactKind,
  runtime?: string,
): { files: PlannedFile[]; trees?: Tree[] } {
  if (!installFs().existsSync(stagedDir)) return { files: [] };
  const root: PlanRoot = kind.home ? 'skills-home' : 'config';

  if (kind.kind === 'skills') {
    // Each child of stagedDir is a prefixed skill directory: gsd-help/, etc.
    const trees = stagedEntries(stagedDir)
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ source: path.join(stagedDir, entry.name), dest: path.join(destDir, entry.name) }));
    return { files: trees.flatMap((tree) => walkStaged(root, tree.source, tree.dest)), trees };
  }

  if (kind.kind === 'kimi-agents') {
    return { files: walkStaged(root, stagedDir, destDir), trees: [{ source: stagedDir, dest: destDir }] };
  }

  // commands or agents
  // For commands: apply prefix unless the destSubpath's last segment already
  // represents the GSD namespace (e.g. 'commands/gsd' → last segment 'gsd').
  // Single source of truth: runtimeArtifactLayout.isNamespacedByDir (#2871
  // Phase 2 review finding — this rule previously drifted independently
  // across install-engine.cts / surface.cts / runtime-artifact-layout.cts).
  const namespacedByDir = runtimeArtifactLayout.isNamespacedByDir(kind.kind, kind.destSubpath, kind.prefix);
  const files: PlannedFile[] = [];
  for (const entry of stagedEntries(stagedDir)) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.md')) continue;
    const stem = entry.name.slice(0, -3); // strip .md

    let destName: string;
    if (kind.kind === 'agents') {
      // Agent files already carry the gsd- prefix in the source dir.
      // #2099: descriptor-driven via hostBehaviors.agentFileExtension (was
      // hardcoded `runtime === 'copilot'`). copilot declares '.agent.md';
      // every other runtime's descriptor leaves this unset, so destName falls
      // back to entry.name unchanged (byte-parity, #1575 origin comment).
      const agentExt: unknown = runtime ? hostBehaviorsFor(runtime).agentFileExtension : undefined;
      destName = typeof agentExt === 'string' && agentExt !== ''
        ? entry.name.replace(/\.md$/, agentExt)
        : entry.name;
    } else {
      // Commands: filename composition (namespacedByDir ? `${stem}.md` :
      // `${prefix}${stem}.md`) is single-sourced with resolveTriggerSurface's
      // destPath prediction via composeCommandFilename (#2871 Phase 2 review
      // finding). Byte-identical to the prior separate namespacedByDir/flat
      // branches — see that helper's doc comment for why the namespacedByDir
      // case reconstructing `${stem}.md` is always exactly `entry.name`.
      destName = runtimeArtifactLayout.composeCommandFilename(namespacedByDir, kind.prefix, stem);
    }
    files.push(artifactEntry(root, path.join(stagedDir, entry.name), path.join(destDir, destName)));
  }
  return { files };
}

/** The installation-owned Runtime Surface corpus: a package tree copied whole below `gsd-core/`. */
function planCorpusTree(source: string, destination: string): { files: PlannedFile[]; trees: Tree[] } {
  return { files: walkStaged('config', source, destination), trees: [{ source, dest: destination }] };
}

/**
 * The corpus copies a skills runtime keeps below `gsd-core/`. They are the authoring source the
 * Runtime Surface re-stages from, so the D5 check skips them by this list (#6054).
 */
function corpusTrees(packageRoot: string, configDir: string): Array<Tree & { kind: 'commands' | 'agents' }> {
  const corpusRoot = path.join(configDir, 'gsd-core');
  return [
    { kind: 'commands', source: path.join(packageRoot, 'commands', 'gsd'), dest: path.join(corpusRoot, 'commands', 'gsd') },
    { kind: 'agents', source: path.join(packageRoot, 'agents'), dest: path.join(corpusRoot, 'agents') },
  ];
}

/** One flattened OpenCode-family command; the install rewrites and converts its content. */
function familyCommandEntry(source: string, dest: string): PlannedFile {
  return { section: 'artifact-kinds', root: 'config', mode: 'copy', source, dest, transform: 'command' };
}

/** commands/gsd/**\/*.md -> <destDir>/gsd-<...>.md */
function planFamilyCommands(srcDir: string, destDir: string, prefix = 'gsd'): PlannedFile[] {
  if (!installFs().existsSync(srcDir)) return [];
  return stagedEntries(srcDir).flatMap((entry) => {
    const source = path.join(srcDir, entry.name);
    if (entry.isDirectory()) return planFamilyCommands(source, destDir, `${prefix}-${entry.name}`);
    if (!entry.name.endsWith('.md')) return [];
    return [familyCommandEntry(source, path.join(destDir, `${prefix}-${entry.name.replace('.md', '')}.md`))];
  });
}

/** One SKILL.md per first-party command of an OpenCode-family runtime. */
function planFamilySkills(rawDir: string, dest: string, kind: ArtifactKind): PlannedFile[] {
  const root: PlanRoot = kind.home ? 'skills-home' : 'config';
  return stagedEntries(rawDir)
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => ({
      section: 'artifact-kinds' as const,
      root,
      mode: 'copy' as const,
      source: path.join(rawDir, entry.name),
      dest: path.join(dest, `${kind.prefix}${entry.name.slice(0, -3)}`, 'SKILL.md'),
      transform: 'command' as const,
    }));
}

/** Claude local (`legacy-flat`): each command as `commands/gsd-<stem>.md` (#1367). */
function planFlatCommands(srcDir: string, commandsDir: string): PlannedFile[] {
  if (!fs.existsSync(srcDir)) return [];
  return fs.readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => familyCommandEntry(path.join(srcDir, entry.name), path.join(commandsDir, `gsd-${entry.name}`)));
}

/** Hermes reads DESCRIPTION.md at the top of each skill category (#2090); not a layout kind. */
function planHermesDescription(ctx: PlanContext): PlannedFile[] {
  if (!hostBehaviorsFor(ctx.runtime).writeCategoryDescription) return [];
  return [{
    section: 'artifact-kinds',
    root: 'config',
    mode: 'generate',
    dest: path.join(ctx.configDir, 'skills', 'gsd', 'DESCRIPTION.md'),
  }];
}

/** The runtime's native extension/plugin files and the CommonJS marker beside the plugin (#2544). */
function planNativePlugin(
  behaviors: ReturnType<typeof hostBehaviorsFor>,
  configDir: string,
  packageRoot: string,
): { plugin?: PlannedFile; marker?: PlannedFile; cli?: PlannedFile } {
  const planned: { plugin?: PlannedFile; marker?: PlannedFile; cli?: PlannedFile } = {};
  const entry = (declared: unknown): PlannedFile | undefined => {
    const plugin = declared as { source?: string; dir: string; file: string } | undefined;
    if (!plugin?.source) return undefined;
    const source = path.join(packageRoot, plugin.source);
    if (!installFs().existsSync(source)) return undefined;
    // Confine the FULL dest path (dir + file), not just the dir: a descriptor whose
    // `file` carried `..`, an absolute path or a NUL byte must not leave configHome.
    const confined = assertDestWithinConfigHome(configDir, path.join(plugin.dir, plugin.file));
    // Kept relative to `configDir` as given, so a symbolic root stays symbolic.
    const dest = path.join(configDir, path.relative(path.resolve(configDir), confined));
    return { section: 'native-plugin', root: 'config', mode: 'copy', source, dest, transform: 'none' };
  };
  const plugin = entry(behaviors.nativePlugin);
  if (plugin) {
    planned.plugin = plugin;
    planned.marker = {
      section: 'native-plugin',
      root: 'config',
      mode: 'merge',
      dest: path.join(path.dirname(plugin.dest), 'package.json'),
      condition: 'marker-not-foreign',
    };
  }
  // OpenCode 2.x terminal-client plugin (ADR-5331 Phase 3).
  const cli = entry(behaviors.nativeCliPlugin);
  if (cli) planned.cli = cli;
  return planned;
}

/**
 * Whether the install materializes a layout at this scope. Claude local (`legacy-flat`) and
 * a rules-only local install (Cline) do not, even when their layout declares agents (#2875).
 * The first-party descriptor alone decides: a runtime it does not list, or a registry that
 * does not load, answers false.
 */
function isSkillsRuntimeInstall(runtime: string, scope: InstallScope): boolean {
  const behaviors = hostBehaviorsFor(runtime);
  if (isLegacyFlatLocalInstall(behaviors, scope)) return false;
  if (!isGlobalScope(scope) && behaviors.localCommandsViaRules) return false;
  let layout: { global?: unknown; local?: unknown } | undefined;
  try {
    const registry = _require('./capability-registry.cjs') as {
      runtimes?: Record<string, { runtime?: { artifactLayout?: { global?: unknown; local?: unknown } } }>;
    };
    layout = registry.runtimes?.[runtime]?.runtime?.artifactLayout;
  } catch {
    return false;
  }
  if (!layout) return false;
  const kinds = isGlobalScope(scope) ? layout.global : layout.local;
  return Array.isArray(kinds) && kinds.length > 0;
}

/** One installed third-party capability skill: its two entries, and the text the writer puts there. */
interface CapabilitySkill {
  capId: string;
  content: string;
  skill: PlannedFile;
  marker: PlannedFile;
}

/**
 * The installed capability skills an OpenCode-family install writes beside `firstParty`
 * (#2362). First-party wins a stem, and without a registry there are none.
 */
function planCapabilitySkills(
  dest: string,
  kind: ArtifactKind,
  firstParty: PlannedFile[],
  resolvedProfile: ResolvedProfile | undefined,
  capabilityRegistry: unknown,
): CapabilitySkill[] {
  if (!capabilityRegistry) return [];
  const taken = new Set(firstParty.map((file) => path.basename(path.dirname(file.dest)).slice(kind.prefix.length)));
  const stems: Iterable<string> = resolvedProfile && resolvedProfile.skills === '*'
    ? installProfiles.capabilityClusterStems(capabilityRegistry)
    : (resolvedProfile && resolvedProfile.skills) || [];
  const planned: CapabilitySkill[] = [];
  for (const stem of stems) {
    if (taken.has(stem)) continue;
    const found = installProfiles.readInstalledCapabilitySkill(stem, capabilityRegistry);
    if (found === null) continue; // absent/malformed/unowned
    const skillName = `${kind.prefix}${stem}`;
    if (!isPathConfined(skillName, dest)) continue;
    const entry = (name: string): PlannedFile => configEntry(
      'artifact-kinds', path.join(dest, skillName, name), 'generate',
      { root: kind.home ? 'skills-home' : 'config', condition: 'skill-path-not-a-symlink' },
    );
    planned.push({
      capId: found.capId,
      content: found.content,
      skill: entry('SKILL.md'),
      marker: entry(installProfiles.CAPABILITY_SKILL_MARKER),
    });
  }
  return planned;
}

/** The skill file GSD writes the user's dev preferences to, in a skills directory. */
function devPreferencesSkillFile(skillsDir: string, prefix: string): string {
  return path.join(skillsDir, prefix === '' ? 'dev-preferences' : 'gsd-dev-preferences', 'SKILL.md');
}

/**
 * The dev-preferences skill the runtimes that migrate a legacy
 * `commands/gsd/dev-preferences.md` write from it (#2973).
 */
function planUserSkills(runtime: string, skillsDir: string, kind: ArtifactKind): PlannedFile[] {
  if (!hostBehaviorsFor(runtime).legacyCommandsGsdInstallMigration) return [];
  return [configEntry(
    'artifact-kinds', devPreferencesSkillFile(skillsDir, kind.prefix), 'merge',
    { root: kind.home ? 'skills-home' : 'config', condition: 'user-dev-preferences-present' },
  )];
}

/** The user's own files under `gsd-core/`, which a reinstall carries over the copy (#2771). */
function planPreservedUserFiles(configDir: string): PlannedFile[] {
  // Required here, not at load: install-engine sits above the plan modules.
  const { USER_OWNED_ARTIFACTS } = _require('./install-engine.cjs') as { USER_OWNED_ARTIFACTS: string[] };
  return USER_OWNED_ARTIFACTS.map((name) => configEntry(
    'payload', path.join(configDir, 'gsd-core', name), 'merge', { condition: 'user-file-present' },
  ));
}

/** `ctx.resolvedProfile`, or `ctx.profile` resolved as the installer resolves it. */
function planProfile(ctx: PlanContext): ResolvedProfile {
  return ctx.resolvedProfile ?? installProfiles.resolveInstallProfile({
    profileName: ctx.profile ?? 'full',
    manifest: installProfiles.loadSkillsManifest(path.join(ctx.packageRoot, 'commands', 'gsd')),
    registry: ctx.capabilityRegistry,
  });
}

/**
 * Stage the artifact kinds against a scratch directory, never the target, and list their
 * destinations under `ctx.configDir`. Every scratch directory is appended to `cleanupDirs`,
 * and removed here when this function throws.
 */
function planArtifactKinds(ctx: PlanContext, cleanupDirs: string[]): PlannedFile[] {
  const staged: string[] = [];
  try {
    const files = stageArtifactKinds(ctx, staged);
    cleanupDirs.push(...staged);
    return files;
  } catch (err) {
    removeStaging(staged);
    throw err;
  }
}

function stageArtifactKinds(ctx: PlanContext, cleanupDirs: string[]): PlannedFile[] {
  const commandsDir = path.join(ctx.packageRoot, 'commands', 'gsd');
  const resolvedProfile = planProfile(ctx);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-plan-'));
  cleanupDirs.push(scratch);
  const behaviors = hostBehaviorsFor(ctx.runtime);
  const homeDir = ctx.homeDir ?? os.homedir();
  const layout = runtimeArtifactLayout.resolveRuntimeArtifactLayout(
    ctx.runtime, scratch, ctx.scope, ctx.capabilityRegistry,
  );
  const combined = shouldInstallCombinedFamily(behaviors);
  const skillsRuntime = isSkillsRuntimeInstall(ctx.runtime, ctx.scope);
  // The OpenCode family writes commands and skills itself; only agents go through the layout.
  const agentsOnly = combined || !skillsRuntime;
  const standaloneAgents = shouldInstallStandaloneAgents(Boolean(behaviors.pluginOnlyInstall), skillsRuntime);
  // Neither a skills layout nor standalone agents: a plugin-only runtime outside its layout.
  const wanted = !skillsRuntime && !standaloneAgents
    ? []
    : layout.kinds.filter((kind) => !agentsOnly || kind.kind === 'agents');

  const stage = () => createRuntimeArtifactInstallPlan({
    layout: { ...layout, kinds: wanted },
    resolvedProfile,
    homedir: () => os.homedir(),
    platform: process.platform,
    projectDir: scratch,
  });
  let planned = stage();
  // As the install does for a global scope whose config dir holds no corpus yet: stage from
  // this package. Required here, not at load: install-engine sits above the plan modules.
  const engine = _require('./install-engine.cjs') as {
    isRuntimeSurfaceSourceUnavailable: (message: string) => boolean;
    withInstallerPackageSource: <T>(configDir: string, fn: () => T) => T;
  };
  if (!planned.ok && isGlobalScope(ctx.scope) && planned.cleanupDirs.length === 0 &&
      engine.isRuntimeSurfaceSourceUnavailable(planned.message)) {
    planned = engine.withInstallerPackageSource(scratch, stage);
  }
  // Every directory is recorded before the next step can throw, so the caller can remove them.
  cleanupDirs.push(...(planned.ok ? planned.plan.cleanupDirs : planned.cleanupDirs));
  if (!planned.ok) throw new Error(planned.message);

  const files: PlannedFile[] = [];
  const retarget = (dest: string, kind: ArtifactKind): string => kind.home
    ? path.join(homeDir, path.relative(os.homedir(), kind.home), path.relative(kind.home, dest))
    : path.join(ctx.configDir, path.relative(scratch, dest));

  const skills = layout.kinds.find((kind) => kind.kind === 'skills');
  const skillsDest = skills && (combined || skillsRuntime)
    ? retarget(path.join(skills.home ?? scratch, skills.destSubpath), skills)
    : undefined;

  if (combined) {
    const rawDir = installProfiles.stageSkillsForProfile(commandsDir, resolvedProfile);
    files.push(...planFamilyCommands(rawDir, path.join(ctx.configDir, String(behaviors.flatCommandDir || 'command'))));
    if (skills && skillsDest !== undefined) {
      const firstParty = planFamilySkills(rawDir, skillsDest, skills);
      const thirdParty = planCapabilitySkills(skillsDest, skills, firstParty, resolvedProfile, ctx.capabilityRegistry);
      files.push(...firstParty, ...thirdParty.flatMap((capability) => [capability.skill, capability.marker]));
    }
  }
  if (skills && skillsDest !== undefined) files.push(...planUserSkills(ctx.runtime, skillsDest, skills));
  // When the migration cannot write that skill, the legacy file is put back (#2875).
  if (skillsRuntime && behaviors.legacyCommandsGsdInstallMigration) {
    files.push(configEntry(
      'artifact-kinds', path.join(ctx.configDir, 'commands', 'gsd', 'dev-preferences.md'), 'merge',
      { condition: 'legacy-dev-preferences-not-migrated' },
    ));
  }

  for (const item of planned.plan.items) {
    const kind = wanted.find((k) => k.kind === item.kind);
    if (!kind) throw new Error(`Install plan returned unknown artifact kind: ${item.kind}`);
    for (const file of planStagedKind(item.sourceDir, item.destDir, kind, ctx.runtime).files) {
      files.push({ ...file, dest: retarget(file.dest, kind) });
    }
  }

  if (standaloneAgents && !behaviors.localCommandsViaRules) {
    const commandsDest = path.join(ctx.configDir, 'commands');
    files.push(...planFlatCommands(installProfiles.stageSkillsForProfile(commandsDir, resolvedProfile), commandsDest));
    // The pre-#1367 layout's dev-preferences moves to the flat name.
    files.push({
      section: 'artifact-kinds',
      root: 'config',
      mode: 'merge',
      dest: path.join(commandsDest, 'gsd-dev-preferences.md'),
      condition: 'legacy-commands-gsd-dev-preferences-nonempty',
    });
  }

  if (skillsRuntime) {
    files.push(...planHermesDescription(ctx));
    // The durable Runtime Surface corpus; its installed text is rewritten in place afterwards
    // for runtimes that declare `rewritesClaudeOnlyForms` (#4779).
    const required = requiredRuntimeSurfaceSources(layout, ctx.scope);
    for (const tree of corpusTrees(ctx.packageRoot, ctx.configDir)) {
      if (required.has(tree.kind)) files.push(...planCorpusTree(tree.source, tree.dest).files);
    }
  }

  return files;
}

// Group (e): each destination has one name rule, shared by the plan and by the writer.

/** A file GSD generates or merges into. */
function configEntry(
  section: SectionId,
  dest: string,
  mode: 'generate' | 'merge',
  extra: { root?: PlanRoot; condition?: string; executable?: boolean } = {},
): PlannedFile {
  return { section, dest, mode, root: 'config', ...extra };
}

function planInstallManifest(configDir: string): PlannedFile {
  return configEntry('install-manifest', path.join(configDir, 'gsd-file-manifest.json'), 'generate');
}

function planProfileMarker(configDir: string): PlannedFile {
  return configEntry('profile-marker', path.join(configDir, '.gsd-profile'), 'generate');
}

/** The machine-wide defaults a non-Claude install records, under `<home>/.gsd/`. */
function planDefaults(gsdDir: string): { defaults: PlannedFile; provenance: PlannedFile } {
  const entry = (name: string): PlannedFile => configEntry(
    'runtime-config', path.join(gsdDir, name), 'merge', { root: 'user-store', condition: 'not-test-mode' },
  );
  return { defaults: entry('defaults.json'), provenance: entry('defaults-provenance.json') };
}

function hooksJsonEntry(section: SectionId, dir: string): PlannedFile {
  return configEntry(section, path.join(dir, 'hooks.json'), 'merge');
}

function copilotHookEntry(configDir: string): PlannedFile {
  const { GSD_COPILOT_HOOK_FILE } = _require('./runtime-hooks-surface.cjs') as { GSD_COPILOT_HOOK_FILE: string };
  return configEntry('runtime-config', path.join(configDir, 'hooks', GSD_COPILOT_HOOK_FILE), 'generate');
}

function copilotEntries(configDir: string, projectDir?: string): {
  instructions: PlannedFile;
  agentsMd?: PlannedFile;
  hook: PlannedFile;
} {
  const merge = (dest: string, root: PlanRoot): PlannedFile =>
    configEntry('runtime-config', dest, 'merge', { root, condition: 'instructions-template-present' });
  return {
    instructions: merge(path.join(configDir, 'copilot-instructions.md'), 'config'),
    // #786: a repository-root file, so only a local install writes it.
    ...(projectDir === undefined ? {} : { agentsMd: merge(path.join(projectDir, 'AGENTS.md'), 'project') }),
    hook: copilotHookEntry(configDir),
  };
}

/** `homeDir` is set for a global install, which also merges `~/.agents/AGENTS.md`. */
function clineEntries(configDir: string, homeDir?: string): {
  rules: PlannedFile;
  hook: PlannedFile;
  agentsMd?: PlannedFile;
} {
  const rulesDir = path.join(configDir, '.clinerules');
  return {
    rules: configEntry('runtime-config', path.join(rulesDir, 'gsd.md'), 'generate'),
    hook: configEntry('runtime-config', path.join(rulesDir, 'hooks', 'PreToolUse'), 'generate', { executable: true }),
    ...(homeDir === undefined ? {} : {
      agentsMd: configEntry('runtime-config', path.join(homeDir, '.agents', 'AGENTS.md'), 'merge', {
        root: 'user-store',
        condition: 'agents-md-writable',
      }),
    }),
  };
}

/** Executable hook scripts copied from `srcDir`; a script the package does not ship is left out. */
function planHookScripts(
  section: SectionId,
  destDir: string,
  srcDir: string,
  scripts: readonly string[],
): PlannedFile[] {
  return scripts.flatMap((name) => {
    const source = path.join(srcDir, name);
    if (!fs.existsSync(source)) return [];
    return [{
      section, root: 'config' as const, mode: 'copy' as const, source,
      dest: path.join(destDir, name), transform: 'hook-script' as const, executable: true,
    }];
  });
}

/** One `hooks/lib/` helper that a hand-picked hook bundle requires. */
function hookLibEntry(section: SectionId, source: string, dest: string): PlannedFile {
  return { section, root: 'config', mode: 'copy', source, dest, transform: 'hook-script' };
}

/** The `hooks/lib/` helpers the given hook sources require, transitively. */
function planRequiredHookLibs(
  section: SectionId,
  hooksDest: string,
  srcHooksDir: string,
  seeds: PlannedFile[],
  runtimeLabel: string,
): PlannedFile[] {
  const { walkTransitiveHookLibs } = _require('./runtime-hooks-surface.cjs') as {
    walkTransitiveHookLibs: (
      opts: { seedSources: string[]; srcLibDir: string; runtimeLabel: string },
      visit: (name: string, source: string) => void,
    ) => void;
  };
  const files: PlannedFile[] = [];
  walkTransitiveHookLibs({
    seedSources: seeds.map((file) => fs.readFileSync(String(file.source), 'utf8')),
    srcLibDir: path.join(srcHooksDir, 'lib'),
    runtimeLabel,
  }, (name, source) => files.push(hookLibEntry(section, source, path.join(hooksDest, 'lib', name))));
  return files;
}

/** A hook bus that copies its own scripts and merges `hooks.json` (Cursor, Windsurf). */
function planScriptHookBus(ctx: PlanContext, scripts: readonly string[], runtimeLabel: string): PlannedFile[] {
  const srcHooks = path.join(ctx.packageRoot, 'hooks');
  const hooksDest = path.join(ctx.configDir, 'hooks');
  const copies = planHookScripts('runtime-config', hooksDest, srcHooks, scripts);
  const marker: PlannedFile[] = copies.length > 0
    ? [{ ...planCommonJsMarker(ctx.configDir, ctx), section: 'runtime-config' }]
    : [];
  return [
    ...copies,
    ...planRequiredHookLibs('runtime-config', hooksDest, srcHooks, copies, runtimeLabel),
    ...marker,
    hooksJsonEntry('runtime-config', ctx.configDir),
  ];
}

/** #6158: every `gsd-*.md` role source except the `.compact.md` renderings, in a fixed order. */
function codexAgentSourceFiles(agentsSrc: string): string[] {
  return fs.readdirSync(agentsSrc)
    .filter((f) => f.startsWith('gsd-') && f.endsWith('.md') && !f.endsWith('.compact.md'))
    .sort();
}

/** The role name Codex knows an agent source by, which names its `.toml`. */
function codexAgentTomlName(file: string, source: string): string {
  const conversion = _require('./runtime-artifact-conversion.cjs') as {
    extractFrontmatterAndBody: (content: string) => { frontmatter: string };
    extractFrontmatterField: (frontmatter: string, field: string) => string | null;
    convertClaudeToCodexMarkdown: (content: string) => string;
  };
  const { frontmatter } = conversion.extractFrontmatterAndBody(source);
  // Resolve identity from converted frontmatter, matching the header conversion of the emitted `.toml`.
  return conversion.extractFrontmatterField(conversion.convertClaudeToCodexMarkdown(frontmatter), 'name')
    || file.replace(/\.md$/, '');
}

/** The hook files Codex stages from `hooks/dist/` (#2153). */
const CODEX_HOOKS_TO_COPY = [
  'gsd-check-update.js',
  'gsd-check-update-worker.js',
  'managed-hooks-registry.cjs',
];

/** The hook scripts and helpers of a Codex install, in the order it writes them. */
function planCodexHooks(ctx: PlanContext): { scripts: PlannedFile[]; libs: PlannedFile[] } {
  const src = path.join(ctx.packageRoot, 'hooks', 'dist');
  if (!fs.existsSync(src)) return { scripts: [], libs: [] };
  const dest = path.join(ctx.configDir, 'hooks');
  const scripts = fs.readdirSync(src)
    .filter((name) => CODEX_HOOKS_TO_COPY.includes(name) && fs.statSync(path.join(src, name)).isFile())
    .map((name): PlannedFile => {
      const file = hookTreeFile('codex', 'config', path.join(src, name), path.join(dest, name));
      if (name.endsWith('.js')) return { ...file, transform: 'hook-script', executable: true };
      return { ...file, executable: true };
    });
  return { scripts, libs: planRequiredHookLibs('codex', dest, src, scripts, 'Codex') };
}

function planCodex(ctx: PlanContext): PlannedFile[] {
  if (resolveInstallPlan(ctx.runtime).installSurface !== 'codex-toml') return [];
  const agentsSrc = installProfiles.stageAgentsForProfile(path.join(ctx.packageRoot, 'agents'), planProfile(ctx));
  const tomls = codexAgentSourceFiles(agentsSrc).map((file) => {
    const name = codexAgentTomlName(file, fs.readFileSync(path.join(agentsSrc, file), 'utf8'));
    return configEntry('codex', path.join(ctx.configDir, 'agents', `${name}.toml`), 'generate');
  });
  const hooks = planCodexHooks(ctx);
  return [
    ...tomls,
    configEntry('codex', path.join(ctx.configDir, 'config.toml'), 'merge'),
    ...hooks.scripts,
    ...hooks.libs,
    ...(hooks.scripts.length > 0 ? [{ ...planCommonJsMarker(ctx.configDir, ctx), section: 'codex' as const }] : []),
    { ...hooksJsonEntry('codex', ctx.configDir), condition: 'codex-hooks-feature-enabled' },
    // The Windows launcher of the SessionStart hook.
    configEntry('codex', path.join(ctx.configDir, 'hooks', 'gsd-check-update.cmd'), 'generate', {
      condition: 'windows-and-codex-hooks-feature-enabled',
    }),
  ];
}

/** `settings.json`-surface runtimes: the settings file of this scope, and Antigravity's hooks.json. */
function planSettingsSurface(ctx: PlanContext): PlannedFile[] {
  const plan = resolveInstallPlan(ctx.runtime);
  const byScope = hostBehaviorsFor(ctx.runtime).settingsFileByScope as Record<string, string> | undefined;
  const local = !isGlobalScope(ctx.scope) && byScope?.local;
  const entry = (name: string, condition: string): PlannedFile =>
    configEntry('runtime-config', path.join(ctx.configDir, name), 'merge', { condition });
  const files: PlannedFile[] = [];
  if (plan.writesSharedSettings) {
    files.push(entry(local || byScope?.global || 'settings.json', 'settings-file-parseable'));
    // #338: a local install moves GSD's entries out of the shared file.
    if (local) files.push(entry('settings.json', 'shared-settings-hold-gsd-entries'));
  }
  if (plan.hooksSurface === 'antigravity-hooks-json') {
    const dir = isGlobalScope(ctx.scope) ? path.join(ctx.homeDir ?? os.homedir(), '.gemini', 'config') : ctx.configDir;
    files.push({ ...hooksJsonEntry('runtime-config', dir), condition: 'antigravity-hook-to-register' });
  }
  if (plan.finishPermissionWriter === 'opencode' || plan.finishPermissionWriter === 'kilo') {
    // The `.jsonc` file is edited instead when the user already has one.
    files.push(
      entry(`${plan.finishPermissionWriter}.json`, 'no-jsonc-config'),
      entry(`${plan.finishPermissionWriter}.jsonc`, 'jsonc-config-present'),
    );
  }
  if (plan.finishPermissionWriter === 'antigravity') {
    // Its permission rules go into the settings file, which is listed already when GSD shares it.
    if (!plan.writesSharedSettings) files.push(entry('settings.json', 'settings-file-parseable'));
    files.push(entry('mcp_config.json', 'mcp-config-parseable'));
  }
  return files;
}

function planRuntimeConfig(ctx: PlanContext): PlannedFile[] {
  const plan = resolveInstallPlan(ctx.runtime);
  if (plan.installSurface === 'codex-toml') return [];
  const global = isGlobalScope(ctx.scope);
  const homeDir = ctx.homeDir ?? os.homedir();
  const files: PlannedFile[] = [];
  if (plan.installSurface === 'copilot-instructions') {
    files.push(...Object.values(copilotEntries(ctx.configDir, global ? undefined : ctx.projectDir ?? process.cwd())));
  } else if (plan.installSurface === 'cursor-hooks-json') {
    const bus = _require('./host-integration-adapters/imperative-hook-bus.cjs') as {
      resolveManagedHookEvents: (events: unknown) => readonly string[];
      resolveHookScripts: (events: readonly string[]) => readonly string[];
    };
    const events = bus.resolveManagedHookEvents(hostBehaviorsFor(ctx.runtime).managedHookEvents);
    files.push(...planScriptHookBus(ctx, bus.resolveHookScripts(events), 'Cursor'));
  } else if (plan.installSurface === 'profile-marker-only') {
    if (plan.hooksSurface === 'kimi-hooks-toml' && global) {
      if (ctx.hooksHomeDir === undefined) {
        throw new Error(`install plan: "${ctx.runtime}" needs hooksHomeDir for its own hook root`);
      }
      files.push(configEntry('runtime-config', path.join(ctx.hooksHomeDir, 'config.toml'), 'merge', { root: 'hooks-home' }));
    }
    if (plan.hooksSurface === 'windsurf-hooks-json') {
      const { GSD_WINDSURF_HOOK_SCRIPTS } = _require('./runtime-hooks-surface.cjs') as {
        GSD_WINDSURF_HOOK_SCRIPTS: readonly string[];
      };
      files.push(...planScriptHookBus(ctx, GSD_WINDSURF_HOOK_SCRIPTS, 'Windsurf'));
    }
  } else if (plan.installSurface === 'cline-rules') {
    files.push(...Object.values(clineEntries(ctx.configDir, global ? homeDir : undefined)));
  } else {
    files.push(...planSettingsSurface(ctx));
  }
  return files;
}

/** `.gsd/defaults.json` and its provenance, for runtimes without native model aliases. */
function planUserDefaults(ctx: PlanContext): PlannedFile[] {
  // #2834: non-Claude runtimes record themselves in the machine-wide defaults (Codex too).
  if (hostBehaviorsFor(ctx.runtime).nativeModelAliases) return [];
  const home = ctx.gsdHomeDir ?? ctx.homeDir ?? os.homedir();
  return Object.values(planDefaults(path.join(home, '.gsd')));
}

const PLANNERS: Partial<Record<SectionId, Planner>> = {
  codex: (ctx) => planCodex(ctx),

  // The defaults are written by every surface that reaches the install's finish step, and by
  // Codex before it generates agents.
  'runtime-config': (ctx) => [...planRuntimeConfig(ctx), ...planUserDefaults(ctx)],

  'install-manifest': (ctx) => [planInstallManifest(ctx.configDir)],

  'profile-marker': (ctx) => [planProfileMarker(ctx.configDir)],

  'artifact-kinds': (ctx, cleanupDirs) => {
    if (!cleanupDirs) throw new Error('planSection("artifact-kinds") needs a cleanupDirs array for its staged sources');
    return planArtifactKinds(ctx, cleanupDirs);
  },

  'native-plugin': (ctx) => {
    const behaviors = hostBehaviorsFor(ctx.runtime);
    if (!behaviors.nativePlugin && !shouldInstallCombinedFamily(behaviors)) return [];
    return Object.values(planNativePlugin(behaviors, ctx.configDir, ctx.packageRoot));
  },

  'shared-hooks': (ctx) => sharedHookRoots(ctx).flatMap((root) => planHooksBundle(root, ctx).files),

  'hooks-lib': (ctx) => sharedHookRoots(ctx).flatMap((root) => planHooksLib(root, ctx).files),

  'commonjs-marker': (ctx) => sharedHookRoots(ctx)
    .filter((root) => planHooksBundle(root, ctx).files.length > 0 || planHooksLib(root, ctx).files.length > 0)
    .map((root) => planCommonJsMarker(root, ctx)),

  scripts: (ctx) => Object.values(planScripts(ctx)).flat(),

  payload: (ctx) => [
    ...planSpecTree(path.join(ctx.packageRoot, 'gsd-core'), path.join(ctx.configDir, 'gsd-core'), 'payload', { runtime: ctx.runtime }).files,
    ...planPreservedUserFiles(ctx.configDir),
  ],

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

/**
 * The entries of one section. `artifact-kinds` stages into scratch directories, which it
 * appends to `cleanupDirs`: its `source` paths live until the caller removes them. A call
 * that throws has removed them already.
 */
function planSection(id: SectionId, ctx: PlanContext, cleanupDirs?: string[]): PlannedFile[] {
  // A deferred local install (Kimi) writes nothing.
  if (hostBehaviorsFor(ctx.runtime).localInstallDeferred && !isGlobalScope(ctx.scope)) return [];
  const planner = PLANNERS[id];
  return planner ? planner(ctx, cleanupDirs) : [];
}

function removeStaging(cleanupDirs: string[]): void {
  for (const dir of cleanupDirs.splice(0)) {
    // Only reached while a planning error is propagating, and that one is what the caller
    // must see. A directory that cannot be removed stays in the OS temp dir.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep going */ }
  }
}

/** Every section. The caller removes `cleanupDirs`; when planning throws, they are removed here. */
function createInstallPlan(ctx: PlanContext): { files: PlannedFile[]; cleanupDirs: string[] } {
  const cleanupDirs: string[] = [];
  try {
    const files = INSTALL_SECTIONS.flatMap((id) => planSection(id, ctx, cleanupDirs));
    return { files, cleanupDirs };
  } catch (err) {
    removeStaging(cleanupDirs);
    throw err;
  }
}

/**
 * `clearDirs` holds the directories one copy has already walked, so each is walked once. A
 * directory another process swaps for a link during that copy is not noticed for its later files.
 */
function refuseUntrustedSymlink(dest: string, opts: ApplyOptions, clearDirs: Set<string>): void {
  if (!opts.symlinkRefusal) return;
  // Required here, not at load: install-engine sits above the plan modules.
  const { hasExistingSymlinkBetween, isSymlinkedDestOptIn } = _require('./install-engine.cjs') as {
    hasExistingSymlinkBetween: (root: string, fullPath: string, options?: { allowOptInFollow?: boolean }) => boolean;
    isSymlinkedDestOptIn: () => boolean;
  };
  // #2393: honor GSD_ALLOW_SYMLINKED_DEST for intentional user-owned symlink layouts.
  const root = path.resolve(opts.rootDir);
  const dir = path.dirname(dest);
  const refused = (target: string): boolean =>
    hasExistingSymlinkBetween(root, target, { allowOptInFollow: isSymlinkedDestOptIn() });
  if (!clearDirs.has(dir)) {
    if (refused(dir)) throw new Error(opts.symlinkRefusal(dir, opts.rootDir));
    clearDirs.add(dir);
  }
  let linked = false;
  try {
    linked = installFs().lstatSync(dest).isSymbolicLink();
  } catch { /* nothing there yet */ }
  if (linked && refused(dest)) throw new Error(opts.symlinkRefusal(dir, opts.rootDir));
}

function applyPlannedFiles(files: PlannedFile[], opts: ApplyOptions): void {
  const io: ApplyFs = opts.fs ?? fs;
  const clearDirs = new Set<string>();
  const madeDirs = new Set<string>();
  for (const file of files) {
    if (file.mode !== 'copy' || file.source === undefined) {
      throw new Error(`applyPlannedFiles: "${file.dest}" is not a copy entry`);
    }
    // ADR-1239 Phase B write-confinement, per entry.
    const dest = assertDestWithinConfigHome(opts.rootDir, file.dest);
    refuseUntrustedSymlink(dest, opts, clearDirs);
    if (opts.trees) continue; // copied below, with its tree
    // #3333: a filesystem is not transactional — a file named by a listing can
    // vanish before this read. Skip it, never crash the whole install.
    if (opts.skipVanishedSource && !io.existsSync(file.source)) continue;

    const parent = path.dirname(dest);
    if (!madeDirs.has(parent)) {
      io.mkdirSync(parent, { recursive: true });
      madeDirs.add(parent);
    }
    let content: string | null = null;
    // A `staged` source already holds its installed content.
    if (file.transform !== undefined && file.transform !== 'none' && file.transform !== 'staged') {
      const transform = opts.transforms?.[file.transform];
      if (!transform) throw new Error(`applyPlannedFiles: no "${file.transform}" transform for "${file.dest}"`);
      content = transform(io.readFileSync(file.source, 'utf8'), file);
    }
    if (content === null) io.copyFileSync(file.source, dest);
    else io.writeFileSync(dest, content);
    if (file.executable) {
      try {
        if (io.chmodSync) io.chmodSync(dest, 0o755);
        else fs.chmodSync(dest, 0o755);
      } catch { /* Windows doesn't support chmod */ }
    }
  }
  for (const tree of opts.trees ?? []) {
    const dest = assertDestWithinConfigHome(opts.rootDir, tree.dest);
    io.cpSync(tree.source, dest, { recursive: true });
  }
}

export = {
  GSD_SCRIPTS_TOP_FILES,
  INSTALL_SECTIONS,
  SHARED_PAYLOAD_FILES,
  SCRIPT_CONVERTING_RUNTIMES,
  GSD_HOOK_LIB_FILES,
  SHARED_HOOKS_DIR_DEFAULT,
  resolveSharedHooksDirName,
  planSpecTree,
  planHooksBundle,
  planHooksLib,
  planCommonJsMarker,
  planScripts,
  planStagedKind,
  planCorpusTree,
  corpusTrees,
  planFamilyCommands,
  familyCommandEntry,
  planFamilySkills,
  planCapabilitySkills,
  devPreferencesSkillFile,
  planFlatCommands,
  planHermesDescription,
  planNativePlugin,
  isSkillsRuntimeInstall,
  planInstallManifest,
  planProfileMarker,
  planDefaults,
  hooksJsonEntry,
  copilotHookEntry,
  copilotEntries,
  clineEntries,
  planHookScripts,
  hookLibEntry,
  CODEX_HOOKS_TO_COPY,
  codexAgentSourceFiles,
  codexAgentTomlName,
  planCodexHooks,
  planSection,
  createInstallPlan,
  applyPlannedFiles,
};
