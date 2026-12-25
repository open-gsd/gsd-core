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

const { hostBehaviorsFor } = _require('./runtime-name-policy.cjs') as typeof import('./runtime-name-policy.cjs');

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

const PLANNERS: Partial<Record<SectionId, Planner>> = {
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

export = { INSTALL_SECTIONS, SHARED_PAYLOAD_FILES, planSpecTree, planSection, createInstallPlan, applyPlannedFiles };
