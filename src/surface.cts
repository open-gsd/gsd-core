/**
 * Runtime surface module — ADR-0011 Phase 2 (Option B).
 *
 * Manages the runtime enable/disable surface state (the `.gsd-surface.json` marker in
 * each runtime's config dir root (e.g., ~/.claude)) independently of the install-time profile marker
 * (`.gsd-profile`). Runtime config locations are resolved by callers.
 *
 * Effective skill set = base profile ∪ explicitAdds − disabledClusters − explicitRemoves,
 * then transitively closed via the manifest.
 *
 * Exports:
 *   readSurface(runtimeConfigDir)
 *   writeSurface(runtimeConfigDir, surfaceState)
 *   resolveSurface(runtimeConfigDir, manifest, clusterMap?, registry?)
 *   applySurface(runtimeConfigDir, layout, manifest, clusterMap?, registry?, opts?, deps?)
 *   listSurface(runtimeConfigDir, manifest, clusterMap?, registry?)
 *   pruneSkillDirs(skillsDir, retainedNames, prefix, manifest)
 *
 * The optional `registry` param (ADR-857 phase 4c) accepts the capability-registry
 * object.  When present, capability clusters are merged into the effective cluster
 * map and the registry is threaded into resolveProfile so capability-contributed
 * skills participate in the base set and disable-ability.  Absent or undefined
 * leaves behaviour identical to the pre-registry path (no-op for current registry
 * where UI=full and the full profile returns '*' regardless).
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/surface.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  platformWriteSync, platformEnsureDir, platformCopyFileSync, platformCopyTreeSync, platformRemoveSync, platformAssertWritable,
  posixNormalize,
} from './shell-command-projection.cjs';
import { hostBehaviorsFor } from './runtime-name-policy.cjs';
import { armArgsNonce, disarmArgsNonce, readInstalledNonce } from './args-terminator.cjs';
import { recordManifestFileHashesResult, tryFileHash, type RewrittenFile } from './install-manifest-record.cjs';
import { tryWithinRootLexical } from './security.cjs';
import { PACKAGE_NAME } from './package-identity.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import installProfiles = require('./install-profiles.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- install-engine is an `export =` module, which only `import x = require` can name (#6331)
import installEngine = require('./install-engine.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import testHomeGuard = require('./real-home-guard.cjs');

/**
 * #3712 test seam, mirroring the `Deps` shape in src/real-home-guard.cts. Declared
 * here rather than imported because that module uses `export =` on a value.
 */
type TestHomeGuardDeps = {
  os?: { homedir(): string; userInfo(): { homedir: string } };
  env?: Record<string, string | undefined>;
};
const {
  readActiveProfile,
  resolveProfile,
  loadSkillsManifest,
  // #2322 HIGH-3: shared marker name — single source of truth with the writer
  // (install-profiles.cts stageSkillsForRuntimeAsSkills) so the prune reader
  // below can never drift from what the stage-time writer actually wrote.
  CAPABILITY_SKILL_MARKER,
} = installProfiles;
import { CLUSTERS } from './clusters.cjs';
import type { ClusterMap } from './clusters.cjs';
// #2870: `isGlobalScope` centralizes the `scope === 'global'` boolean
// projection `applySurface` needs at `computePathPrefix`'s `isGlobal:
// boolean` boundary (see its doc comment in install-scope.cts for why the
// projection is centralized rather than eliminated).
import { isGlobalScope } from './install-scope.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactLayout = require('./runtime-artifact-layout.cjs');
const { findInstallSourceRoot } = runtimeArtifactLayout;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactConversion = require('./runtime-artifact-conversion.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import runtimeArtifactInstallPlan = require('./runtime-artifact-install-plan.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import retiredArtifactCleanup = require('./retired-artifact-cleanup.cjs');
const { assertDestWithinConfigHome } = runtimeArtifactInstallPlan;

const SURFACE_FILE_NAME = '.gsd-surface.json';
const INSTALL_MANIFEST_FILE_NAME = 'gsd-file-manifest.json';

/** Read only the installer-owned relative-include style, failing closed. */
function readRelativeIncludePrefix(runtimeConfigDir: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(runtimeConfigDir, INSTALL_MANIFEST_FILE_NAME), 'utf8'));
    const prefix = (parsed as Record<string, unknown>)?.['relativeIncludePrefix'];
    return typeof prefix === 'string' ? prefix : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AgentCtx {
  runtime: string;
  pathPrefix: string;
  attribution: string | null | undefined;
  /** #2875 Part 2 (row I1): install root, mirrors
   *  runtime-artifact-install-plan.cts's identically-named field — see its
   *  doc comment. */
  targetDir?: string | null;
}

interface ArtifactKind {
  kind: string;
  destSubpath: string;
  prefix: string;
  // #2911: optional install-root override (e.g. Codex skills -> $HOME/.agents),
  // set by resolveRuntimeArtifactLayout's dispatchKindEntry. Must be honored as
  // a FALLBACK by every destination-computation call site — see applySurface.
  home?: string;
  stage: (resolvedProfile: { name: string; skills: Set<string> | '*'; agents: Set<string> }, agentCtx?: AgentCtx) => string;
}

interface Layout {
  runtime: string;
  configDir: string;
  scope?: 'local' | 'global';
  kinds: ArtifactKind[];
}

interface ApplySurfaceOptions {
  resolveAttribution?: (runtime: string) => string | null | undefined;
  homedir?: () => string;
  platform?: string;
  /** Candidate state to publish only after every artifact kind materializes. */
  surfaceState?: SurfaceState | null;
}

// ---------------------------------------------------------------------------
// State IO
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} SurfaceState
 * @property {string} baseProfile
 * @property {string[]} disabledClusters
 * @property {string[]} explicitAdds
 * @property {string[]} explicitRemoves
 */

interface SurfaceState {
  baseProfile: string;
  disabledClusters: string[];
  explicitAdds: string[];
  explicitRemoves: string[];
}

/**
 * Read the surface state from a runtime config directory.
 *
 * @param runtimeConfigDir
 * @returns null if file missing or corrupt
 */
function readSurface(runtimeConfigDir: string): SurfaceState | null {
  const filePath = path.join(runtimeConfigDir, SURFACE_FILE_NAME);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    // Structural validation — must have these fields with expected types
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (typeof p['baseProfile'] !== 'string') return null;
    if (!Array.isArray(p['disabledClusters'])) return null;
    if (!Array.isArray(p['explicitAdds'])) return null;
    if (!Array.isArray(p['explicitRemoves'])) return null;
    return {
      baseProfile: p['baseProfile'],
      disabledClusters: p['disabledClusters'] as string[],
      explicitAdds: p['explicitAdds'] as string[],
      explicitRemoves: p['explicitRemoves'] as string[],
    };
  } catch {
    return null;
  }
}

/**
 * Write the surface state atomically via the platform seam (mkdir + tmp+rename).
 */
function writeSurface(runtimeConfigDir: string, surfaceState: SurfaceState): void {
  platformWriteSync(path.join(runtimeConfigDir, SURFACE_FILE_NAME), JSON.stringify(surfaceState, null, 2) + '\n');
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Expand cluster names to skill stems using the provided clusterMap.
 */
function clustersToSkills(clusterNames: string[], clusterMap: ClusterMap | Record<string, string[]>): Set<string> {
  const result = new Set<string>();
  for (const name of clusterNames) {
    const members = (clusterMap as Record<string, ReadonlyArray<string> | undefined>)[name];
    // FIX 5: guard against non-iterable members — malformed registry must never throw
    if (!Array.isArray(members)) continue;
    for (const s of (members as string[])) result.add(s);
  }
  return result;
}

/**
 * Normalize manifest inputs to the skill-dependency Map shape expected by
 * resolveProfile/computeClosure.
 *
 * Supports:
 *  - canonical Map<string, string[]>
 *  - legacy plain object map: { [stem]: string[] }
 *  - parsed gsd-file-manifest.json object ({ files: { ... } }) by rebuilding
 *    the dependency manifest from the install source tree
 */
function normalizeSkillManifest(runtimeConfigDir: string, manifest: Map<string, string[]> | object | null | undefined): Map<string, string[]> {
  if (manifest instanceof Map) {
    return manifest;
  }
  if (!manifest || typeof manifest !== 'object') {
    return new Map();
  }

  // Legacy/ad-hoc object map: stem -> requires[]
  const arrayEntries = Object.entries(manifest as Record<string, unknown>).filter(([, value]) => Array.isArray(value)) as [string, string[]][];
  if (arrayEntries.length > 0) {
    return new Map(arrayEntries.map(([stem, deps]) => [stem, deps]));
  }

  // Parsed gsd-file-manifest.json shape: rebuild the dependency map from source.
  const manifestObj = manifest as Record<string, unknown>;
  if (manifestObj['files'] && typeof manifestObj['files'] === 'object') {
    const srcCommandsDir = findInstallSourceRoot(runtimeConfigDir);
    return loadSkillsManifest(srcCommandsDir);
  }

  return new Map();
}

/**
 * Resolve the effective surface to a typed profile-like object.
 * Shape: { name, skills: Set<string>|'*', agents: Set<string> }
 *
 * Resolution order:
 * 1. Start with base profile resolved via resolveProfile()
 * 2. Remove skills in disabled clusters
 * 3. Add explicitAdds (and their transitive closure)
 * 4. Remove explicitRemoves (only the stem itself, no cascade)
 *
 * ADR-857 phase 4c: optional registry param.  When present:
 *   - capability clusters are merged into the effective cluster map so
 *     capability-owned skill groups are disable-able.
 *   - registry is threaded into resolveProfile so capability skills
 *     participate in the base skill set and their requires: chains expand.
 */
function resolveSurface(runtimeConfigDir: string, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }, surfaceOverride?: SurfaceState | null): { name: string; skills: Set<string>; agents: Set<string> } {
  // Merge capability clusters into the cluster map when registry is provided.
  // The ADR-857 phase 4a HARD gate guarantees that when a capId matches a CLUSTERS
  // key, the values are EQUAL — so the spread is idempotent for matching names.
  // Defense-in-depth: if a capId collides with a hand-authored CLUSTERS key AND
  // the values DIFFER (future drift bypassing the gate), prefer the hand-authored
  // value so disable behavior is never silently changed by a stale registry entry.
  // Also guard: skip entries whose value is not a string[] (malformed registry).
  let cm: ClusterMap | Record<string, string[]> = clusterMap || CLUSTERS;
  if (registry && registry.capabilityClusters && typeof registry.capabilityClusters === 'object') {
    const baseCm = cm;
    const capClusters = registry.capabilityClusters;
    const merged: Record<string, string[]> = { ...(baseCm as Record<string, string[]>) };
    for (const capId of Object.keys(capClusters)) {
      const val = capClusters[capId];
      // FIX 5: skip malformed (non-array) entries — never throw on bad registry
      if (!Array.isArray(val)) continue;
      // FIX 4: if the capId matches an existing cluster key, only override when
      // the values are identical (guaranteed by 4a gate).  If they differ, the
      // hand-authored value wins — prefer known-correct disable behavior over
      // a potentially stale registry entry.
      if (Object.prototype.hasOwnProperty.call(baseCm, capId)) {
        const existing = (baseCm as Record<string, readonly string[] | string[]>)[capId];
        if (!Array.isArray(existing)) { merged[capId] = val; continue; }
        // Values differ → hand-authored wins (skip the override)
        if (existing.length !== val.length || existing.some((v, i) => v !== val[i])) continue;
      }
      // Prototype-pollution guard (parity with _capabilitySkillsForMode in install-profiles.cts)
      if (capId === '__proto__' || capId === 'constructor' || capId === 'prototype') continue;
      merged[capId] = val;
    }
    cm = merged;
  }
  const skillManifest = normalizeSkillManifest(runtimeConfigDir, manifest);
  const surface = surfaceOverride === undefined ? readSurface(runtimeConfigDir) : surfaceOverride;

  // Determine base profile name: from surface state or from .gsd-profile marker
  const baseProfileName = (surface && surface.baseProfile)
    ? surface.baseProfile
    : (readActiveProfile(runtimeConfigDir) || 'full');

  // Resolve base profile — thread registry so capability skills are included.
  const baseResolved = resolveProfile({
    modes: baseProfileName.split(',').map((s: string) => s.trim()),
    manifest: skillManifest,
    registry,
  });

  // If full, we need to enumerate all skills from the manifest
  let skills: Set<string>;
  if (baseResolved.skills === '*') {
    // Materialize all skill stems from manifest
    skills = new Set<string>();
    for (const [key] of skillManifest) {
      if (!key.startsWith('_calls_agents_')) skills.add(key);
    }
    // Issue #2045 (DEFECT 1): third-party capability skills live at
    // ~/.gsd/capabilities/<id>/skills/<stem>/SKILL.md — NOT in the runtime skills
    // dir → never in skillManifest → never in the Set → surfaced:false. The
    // overlay-aware registry's `capabilityClusters` already covers accepted
    // overlay caps (composed by loadRegistry({includeInstalled})), so union its
    // values into the surfaced Set. This is IDEMPOTENT for first-party skills
    // (their stems are already on disk → already in the Set) and ADDITIVE for
    // third-party skills (the fix). The 'full' profile means everything, and
    // every cap's profileMembership profiles-array includes 'full' (it is the
    // suffix top), so no per-tier gate is needed here — this invariant is owned
    // by gen-capability-registry.cjs deriveProfileMembership (PROFILE_RANK suffix)
    // + deriveCapabilityClusters (same non-empty-skills scoping); revisit both if
    // either derivation changes. Prototype-pollution guard mirrors the cluster-
    // merge block above (lines 217-240). NOTE: third-party cap agents are NOT
    // unioned here (skillManifest has no `_calls_agents_` companion for them) —
    // v1 scopes to skills-only caps per issue #2045; agents are a follow-up.
    if (registry && registry.capabilityClusters && typeof registry.capabilityClusters === 'object') {
      const BANNED = ['__proto__', 'constructor', 'prototype'];
      for (const capId of Object.keys(registry.capabilityClusters)) {
        if (BANNED.includes(capId)) continue;
        const stems = (registry.capabilityClusters as Record<string, unknown>)[capId];
        if (!Array.isArray(stems)) continue;
        for (const s of stems) {
          if (typeof s === 'string' && s.length > 0) skills.add(s);
        }
      }
    }
  } else {
    skills = new Set(baseResolved.skills);
  }

  if (surface) {
    // Step 2: remove disabled cluster members
    const disabledSkills = clustersToSkills(surface.disabledClusters, cm);
    for (const s of disabledSkills) skills.delete(s);

    // Step 3: add explicitAdds with transitive closure
    if (surface.explicitAdds.length > 0) {
      const addSet = new Set(surface.explicitAdds);
      // Compute closure of adds
      const queue = [...addSet];
      const visited = new Set(addSet);
      while (queue.length > 0) {
        const stem = queue.pop()!;
        const deps = skillManifest.get(stem) || [];
        for (const dep of deps) {
          if (!visited.has(dep)) {
            visited.add(dep);
            queue.push(dep);
          }
        }
      }
      for (const s of visited) skills.add(s);
    }

    // Step 4: remove explicitRemoves (stem only, no cascade)
    for (const s of surface.explicitRemoves) {
      skills.delete(s);
    }
  }

  // Derive agents from skills
  const agents = new Set<string>();
  for (const skillStem of skills) {
    const agentRefs = skillManifest.get(`_calls_agents_${skillStem}`) || [];
    for (const agentStem of agentRefs) agents.add(agentStem);
  }

  const name = surface ? `surface:${surface.baseProfile}` : `profile:${baseProfileName}`;
  return { name, skills, agents };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * What applySurface writes to stderr when re-recording install-manifest hashes fails (#6331),
 * so the next install may report the re-staged files as local patches.
 */
const MANIFEST_RECORD_WARNINGS = Object.freeze({
  conflict: 'surface: gsd-file-manifest.json changed while skills were re-staged (a concurrent install?), '
    + 'so their hashes were not re-recorded. The next install may report those skills as locally '
    + 'modified and back them up to gsd-local-patches/.\n',
  unavailable: 'surface: gsd-file-manifest.json could not be read or written after skills were re-staged, '
    + 'so their hashes were not re-recorded. The next install may report those skills as locally '
    + 'modified and back them up to gsd-local-patches/.\n',
});

/**
 * #6331: the install manifest entries for files under the destinations a
 * surface apply is about to sync, each with its pre-sync hash, for
 * recordManifestFileHashes. Keys resolve through resolveManifestKeyPath, the
 * resolver the installer's local-patch scan uses, so a hostile key, a symlink
 * and a Codex skills root outside the config dir are handled the same way.
 * Empty when the manifest is absent or not the documented shape.
 */
function manifestEntriesUnder(layout: Layout, kinds: readonly { dest: string }[]): RewrittenFile[] {
  let files: unknown;
  try {
    files = (JSON.parse(fs.readFileSync(path.join(layout.configDir, INSTALL_MANIFEST_FILE_NAME), 'utf8')) as Record<string, unknown>)?.['files'];
  } catch {
    return [];
  }
  if (!files || typeof files !== 'object' || Array.isArray(files)) return [];
  const redirect = installEngine.manifestSkillsRedirect(layout.runtime, layout, layout.configDir);
  // Lexical containment: the dests are not realpath-resolved by the sync either.
  const dests = kinds.map((k) => path.resolve(k.dest));
  const entries: RewrittenFile[] = [];
  for (const key of Object.keys(files)) {
    // The destination test runs on the lexical path the key names, before the
    // resolver's per-component lstat walk, so a key outside every synced
    // destination costs no lstat (#6331). The redirect is chosen as the
    // resolver chooses it: the config-dir path is missing and the redirected
    // one exists. The resolver can still refuse a redirect that crosses a
    // symlink and fall back to the missing config-dir path; that path has no
    // pre-apply hash, so the recorder never writes its entry.
    const rel = installEngine.normalizeInstallRelativePath(key);
    if (rel === null) continue;
    let lexical = path.resolve(layout.configDir, rel);
    if (redirect && rel.startsWith(redirect.prefix) && !fs.existsSync(lexical)) {
      const redirected = path.resolve(redirect.root, rel.slice(redirect.prefix.length));
      if (fs.existsSync(redirected)) lexical = redirected;
    }
    if (!dests.some((d) => tryWithinRootLexical(lexical, d) !== null)) continue;
    const ref = installEngine.resolveManifestKeyPath(layout.configDir, key, redirect);
    if (ref === null) continue;
    entries.push({ path: ref.fullPath, preHash: tryFileHash(ref.fullPath), key });
  }
  return entries;
}

/**
 * Re-stage the active surface using the resolved layout.
 * Iterates layout.kinds and syncs each artifact kind to its destination.
 */
function applySurface(runtimeConfigDir: string, layout: Layout, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }, opts?: ApplySurfaceOptions, deps: TestHomeGuardDeps = {}): { name: string; skills: Set<string>; agents: Set<string> } {
  if (path.resolve(runtimeConfigDir) !== path.resolve(layout.configDir)) {
    throw new TypeError('applySurface runtimeConfigDir must match layout.configDir');
  }
  // #3712: the dest selection below prefers `kind.home` over layout.configDir and
  // then hands it to the destructive _syncGsdDir, so surface apply is a third
  // escape route into the developer's real home alongside install/uninstall.
  testHomeGuard.assertTestHomeSandboxed('applySurface', layout.runtime, layout.kinds, {
    os: deps.os, env: deps.env,
  });
  const skillManifest = normalizeSkillManifest(layout.configDir, manifest);
  // #6689: a manifest with no skill stems resolves every profile to an empty surface and would have
  // restaged, pruned and rewritten state from nothing. Refuse before resolving, staging, copying or
  // writing anything. Read-only callers (listSurface/resolveSurface) keep the lenient normalization.
  if (![...skillManifest.keys()].some((key) => typeof key === 'string' && !key.startsWith('_calls_agents_'))) {
    throw new Error(
      'applySurface refused: the skill manifest is empty or unusable (no skill entries), so no surface can be derived and nothing was changed. ' +
      'Pass a Map of skill stem to required stems built with loadSkillsManifest(findInstallSourceRoot(runtimeConfigDir)); ' +
      `if the install source is missing or incomplete, install or upgrade gsd-core (\`npm i -g ${PACKAGE_NAME}\`) before materializing this surface.`,
    );
  }
  // #5637: re-staged commands and skills keep the typed-text terminator nonce the install wrote,
  // when it wrote one; this process is not an installer, so nothing armed it.
  // A directory with no nonce (an install from before this change) is re-staged canonical, and a
  // nonce armed earlier in this process for another directory is not carried over.
  if (readInstalledNonce(layout.configDir) !== null) armArgsNonce(layout.configDir, true);
  else disarmArgsNonce();
  const hasCandidateState = opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'surfaceState');
  const candidateState = hasCandidateState ? (opts.surfaceState ?? null) : undefined;
  const resolved = resolveSurface(layout.configDir, skillManifest, clusterMap, registry, candidateState);
  // #1575: agents kind now mirrors createRuntimeArtifactInstallPlan — build
  // agentCtx (pathPrefix + attribution) and pass it to kind.stage() so
  // stageAgentsForRuntimeWithConverter applies the full inline-loop pipeline
  // (pathRewrites -> attribution -> converter -> normalize). Without this,
  // surface-path agents lack path-prefix rewrites and Co-Authored-By trailers,
  // diverging from a fresh install.
  const _homedirFn: () => string = opts?.homedir ?? (() => os.homedir());
  const _resolvedTarget = posixNormalize(path.resolve(layout.configDir));
  const _homeDir = posixNormalize(_homedirFn());
  // #2870: same judgment as createRuntimeArtifactInstallPlan's identical
  // line — `layout.scope` is already the resolved scope value on the
  // `Layout` this function received. `layout.scope` is optional, so the
  // pre-existing `?? 'global'` default is kept ahead of the call: it must
  // run BEFORE `isGlobalScope`, because `isGlobalScope(undefined)` throws
  // (unlike the old inline `undefined === 'global'`, which silently
  // evaluated to `false`) — the default is what makes an undefined scope
  // resolve to `'global'` here, exactly as it did before. `isGlobalScope`
  // then projects the defaulted value to the boolean `computePathPrefix`'s
  // existing `isGlobal: boolean` API requires.
  const _isGlobal = isGlobalScope(layout.scope ?? 'global');
  const _isOpencode = hostBehaviorsFor(layout.runtime).opencodePathPrefix === true;
  const _isWindowsHost = (opts?.platform ?? process.platform) === 'win32';
  // #4377: style is an install-time fact, not a process environment setting.
  // A later gsd-tools surface apply runs in another process, so it must reuse
  // the persisted, root-relative prefix the installer actually emitted.
  const _relativeIncludePrefix = readRelativeIncludePrefix(runtimeConfigDir);
  const _pathPrefix = runtimeArtifactConversion.computePathPrefix({ isGlobal: _isGlobal, isOpencode: _isOpencode, isWindowsHost: _isWindowsHost, resolvedTarget: _resolvedTarget, homeDir: _homeDir, projectRelative: !_isGlobal && typeof _relativeIncludePrefix === 'string', projectRelativePath: _relativeIncludePrefix, localDirName: runtimeArtifactConversion._localIncludeDirName(layout.runtime) });
  const _attribution = opts?.resolveAttribution ? opts.resolveAttribution(layout.runtime) : undefined;
  // #2875 Part 2 (row I1): layout.configDir is this call's install root.
  const agentCtx: AgentCtx = { runtime: layout.runtime, pathPrefix: _pathPrefix, attribution: _attribution, targetDir: layout.configDir };

  const tempDirsToClean: string[] = [];
  // #1575: When the surface has no state modifications AND the base profile is
  // 'full', pass the '*' sentinel for agents staging so ALL agents are staged —
  // matching the install path which uses { skills: '*' }. Without this, agents
  // not referenced by any skill's _calls_agents_ manifest entry would be silently
  // dropped from the surface path. For tiered profiles (core/standard) or when
  // surface mods exist, pass the resolved set so only the filtered subset stages.
  const _surfaceState = candidateState === undefined ? readSurface(layout.configDir) : candidateState;
  const _baseProfileName = (_surfaceState && _surfaceState.baseProfile)
    ? _surfaceState.baseProfile
    : (readActiveProfile(layout.configDir) || 'full');
  const _hasSurfaceMods = !!_surfaceState && (
    _surfaceState.disabledClusters.length > 0 ||
    _surfaceState.explicitAdds.length > 0 ||
    _surfaceState.explicitRemoves.length > 0
  );
  const _isUnmodifiedFull = _baseProfileName === 'full' && !_hasSurfaceMods;
  const stagedKinds: { kind: ArtifactKind; staged: string; dest: string }[] = [];
  try {
    for (const kind of layout.kinds) {
      let staged: string;
      // #4211: kimi-agents is an AGENT kind — kimiAgentsKind.stage() forwards
      // agentCtx into stageAgentsForRuntimeWithConverter exactly as agentsKind
      // does, and createRuntimeArtifactInstallPlan hands every kind the
      // context. Staging it bare here dropped the path-prefix rewrites and the
      // attribution trailer from Kimi's generated subagents, and (under an
      // unmodified `full` profile) staged only the skill-referenced subset the
      // install path stages with `skills: '*'`.
      if (kind.kind === 'agents' || kind.kind === 'kimi-agents') {
        const agentProfile = _isUnmodifiedFull ? { ...resolved, skills: '*' as const } : resolved;
        staged = kind.stage(agentProfile, agentCtx);
      } else {
        staged = kind.stage(resolved);
      }
      // #4211: kimi-agents takes the skill-body rewrite too —
      // createRuntimeArtifactInstallPlan routes `skills` and `kimi-agents`
      // through rewriteStagedSkillBodies together, so omitting it here left
      // Kimi's surface-materialized prompts with unrewritten paths.
      if (kind.kind === 'skills' || kind.kind === 'kimi-agents') {
        runtimeArtifactConversion.rewriteStagedSkillBodies(staged, {
          runtime: layout.runtime,
          configDir: layout.configDir,
          scope: layout.scope ?? 'global',
        });
      } else if (kind.kind === 'commands') {
        const rewritten: string | undefined = runtimeArtifactConversion.rewriteStagedCommandBodies(staged, {
          runtime: layout.runtime,
          configDir: layout.configDir,
          scope: layout.scope ?? 'global',
        }) as string | undefined;
        if (rewritten && rewritten !== staged) {
          staged = rewritten;
          tempDirsToClean.push(rewritten);
        }
      }
      // Share the install-root owner with _copyStaged and the install/uninstall
      // plans. The positive-path writer parity test includes applySurface.
      const installRoot = runtimeArtifactInstallPlan.resolveRuntimeArtifactInstallRoot(layout.configDir, kind);
      const dest = assertDestWithinConfigHome(installRoot, kind.destSubpath);
      stagedKinds.push({ kind, staged, dest });
    }

    // Under `gsd_run`, one path of one kind that a link moves ends the apply before the first write (#7875).
    for (const item of stagedKinds) {
      const installRoot = runtimeArtifactInstallPlan.resolveRuntimeArtifactInstallRoot(layout.configDir, item.kind);
      for (const written of syncedPaths(item.staged, item.dest, item.kind, layout.runtime)) {
        platformAssertWritable(written, installRoot);
      }
    }
    // Do not mutate installed artifacts until every kind has staged
    // successfully. A missing source provider therefore leaves both artifacts
    // and the persisted surface state untouched.
    retiredArtifactCleanup.pruneRetiredRuntimeArtifacts(layout.runtime, layout.configDir);
    // #6331: the sync rewrites installed files the install manifest records
    // (a capability's new skill text after `capability set`). Re-record the
    // ones GSD still owned, as `effort sync --apply` does (#5683), or the next
    // install reports them as local patches.
    // Recorded in a finally, so a sync that fails part-way still records the
    // destinations it finished. An entry under a destination the sync failed
    // in or never reached keeps its entry: its file may have been edited
    // meanwhile, and recording that edit would hide it from the next install.
    const recordedBeforeSync = manifestEntriesUnder(layout, stagedKinds);
    const finished = new Set<string>();
    try {
      for (const item of stagedKinds) {
        const installRoot = runtimeArtifactInstallPlan.resolveRuntimeArtifactInstallRoot(layout.configDir, item.kind);
        _syncGsdDir(item.staged, item.dest, item.kind, skillManifest, layout.runtime, installRoot);
        finished.add(path.resolve(item.dest));
      }
    } finally {
      const dests = stagedKinds.map((item) => path.resolve(item.dest));
      const reached = recordedBeforeSync.filter((entry) => {
        // Recorded only when the entry is under at least one destination and every destination
        // it is under finished. An entry under no destination (a redirect the resolver refused,
        // which fell back to a config-dir path) is excluded here, not left to its null preHash.
        const matching = dests.filter((d) => tryWithinRootLexical(entry.path, d) !== null);
        return matching.length > 0 && matching.every((d) => finished.has(d));
      });
      const recorded = recordManifestFileHashesResult(layout.configDir, reached);
      if (recorded === 'conflict') {
        process.stderr.write(MANIFEST_RECORD_WARNINGS.conflict);
      } else if (recorded === 'unavailable' && reached.length > 0) {
        process.stderr.write(MANIFEST_RECORD_WARNINGS.unavailable);
      }
    }

    if (hasCandidateState) {
      if (candidateState === null) {
        fs.rmSync(path.join(runtimeConfigDir, SURFACE_FILE_NAME), { force: true });
      } else if (candidateState !== undefined) {
        writeSurface(runtimeConfigDir, candidateState);
      }
    }
  } finally {
    for (const dir of tempDirsToClean) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  }
  return resolved;
}

/**
 * Prune GSD-managed skill directories from a skills directory.
 *
 * Removes every directory in `skillsDir` that is GSD-owned but NOT listed
 * in `retainedNames`. User-owned dirs (not matching the GSD ownership criteria)
 * are always preserved. A user-owned dir (isUserOwnedSkillDir) is kept before
 * any criterion below, and named on stderr when it carries the capability marker.
 *
 * Ownership criteria:
 *   - Non-empty prefix (e.g. 'gsd-'): dir name starts with that prefix AND
 *     EITHER appears in the manifest (first-party membership) OR carries the
 *     persisted `CAPABILITY_SKILL_MARKER` file (#2322 HIGH-3: a third-party
 *     capability skill, self-certifying and independent of current registry
 *     state — so an uninstalled/unsurfaced capability's stale skill is still
 *     prunable even though it no longer appears in any registry view). Dirs
 *     that match the prefix but satisfy NEITHER are treated as user-owned and
 *     preserved — this prevents data loss for user-created gsd-* directories.
 *     A warning is written to stderr when such a dir is encountered.
 *   - Empty prefix: dir name appears as a canonical skill stem in the
 *     manifest. User dirs not in the manifest are preserved. (No runtime
 *     declares an empty prefix today; the marker check does not apply here.)
 *   - Empty prefix without manifest, or manifest not a Map: conservative; no
 *     dirs are removed.
 *
 * This is the single point of truth for skill-dir pruning. Both _syncGsdDir
 * (surface apply) and callers that need stand-alone pruning use this function.
 *
 * @param skillsDir        directory that contains the gsd-STEM sub-dirs
 * @param retainedNames    set of directory names to keep (e.g. 'gsd-help')
 * @param prefix           GSD dir prefix, e.g. 'gsd-' (or '')
 * @param manifest         optional; required for the empty-prefix case
 *                         and for manifest-membership gate in prefixed case.
 *                         Must be a Map; any other type is treated as missing.
 * @param below            optional; the install root that each removal must stay in under
 *                         `gsd_run` (#7875)
 */
function pruneSkillDirs(skillsDir: string, retainedNames: Set<string>, prefix: string, manifest?: Map<string, string[]>, below?: string): void {
  if (!fs.existsSync(skillsDir)) return;

  // Finding 2: guard against callers passing a truthy non-Map as manifest.
  // A non-Map manifest would throw on .keys(); treat it as absent and be conservative.
  const safeManifest = (manifest instanceof Map) ? manifest : null;

  // Build the canonical stem set from the manifest (used for both prefixed and Hermes paths).
  // Deletion requires manifest membership — without a valid manifest, be conservative.
  const canonicalStems = safeManifest
    ? new Set([...safeManifest.keys()].filter(k => !k.startsWith('_calls_agents_')))
    : null;

  for (const entry of fs.readdirSync(skillsDir)) {
    const entryPath = path.join(skillsDir, entry);
    // A link that cannot be followed (dangling, or looping) is not a directory
    // GSD wrote, and it must not end the prune.
    let isDirectory: boolean;
    try {
      isDirectory = fs.statSync(entryPath).isDirectory();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ELOOP') {
        process.stderr.write(`surface: cannot stat ${entryPath}, leaving it (${code})\n`);
      }
      continue;
    }
    if (!isDirectory) continue;

    // The user's own dir is never pruned, whatever marker an older install left
    // in it: generate-dev-preferences rewrites SKILL.md there with the user's text.
    if (installProfiles.isUserOwnedSkillDir(entry)) {
      installProfiles.warnMarkedUserSkillDir(entryPath);
      continue;
    }

    let isGsdOwned: boolean;
    if (prefix !== '') {
      if (!entry.startsWith(prefix)) {
        // Does not match prefix at all — user-owned, preserve.
        continue;
      }
      // #2322: an entry in THIS apply's retained set is unambiguously wanted —
      // check that BEFORE the first-party-manifest-membership gate below. The
      // manifest only ever knows gsd-core's own bundled stems; a materialized
      // third-party capability skill (retained via the resolved profile's
      // registry union, #2045/#2322) has no manifest entry at all, so without
      // this early check it fell into the "unknown, preserve with warning"
      // branch on EVERY apply — misreporting a live, GSD-managed capability
      // skill as "user-owned or unknown" noise. This does not change any
      // deletion outcome (a retained entry was always preserved — see the
      // `retainedNames.has(entry)` check further below); it only short-
      // circuits the ambiguous-ownership warning for entries we already know,
      // this apply, are wanted.
      if (retainedNames.has(entry)) continue;
      // Finding 1 fix: prefix match is necessary but NOT sufficient.
      // The dir must also be in the manifest to be considered GSD-owned.
      // A user-created gsd-* dir that isn't in the manifest is preserved with a warning.
      const stem = entry.slice(prefix.length);
      if (canonicalStems && canonicalStems.has(stem)) {
        isGsdOwned = true;
      } else if (fs.existsSync(path.join(entryPath, CAPABILITY_SKILL_MARKER))) {
        // #2322 HIGH-3: not a first-party stem, but self-certified as a
        // GSD-managed THIRD-PARTY capability skill via the persisted marker
        // (written by install-profiles.cts stageSkillsForRuntimeAsSkills at
        // stage time). Without this, an orphaned capability skill — its
        // owning capability uninstalled/unsurfaced and no longer appearing in
        // ANY registry view — had no manifest entry at all and fell into the
        // "unknown, preserve with warning" branch below FOREVER: uninstalling
        // a malicious capability never actually removed its already-staged
        // instructions from the agent's context. The marker makes ownership
        // self-certifying at prune time, independent of current registry
        // state (or even of whether a manifest was supplied at all).
        isGsdOwned = true;
      } else if (!canonicalStems) {
        // No manifest available and no capability marker: cannot confirm
        // ownership — preserve conservatively (silent).
        continue;
      } else {
        process.stderr.write(
          `[gsd] Warning: ${entry} matches GSD prefix '${prefix}' but is not in the manifest — preserving (user-owned or unknown)\n`
        );
        continue;
      }
    } else if (canonicalStems) {
      // Hermes: GSD-owned iff the directory name appears in the canonical manifest.
      isGsdOwned = canonicalStems.has(entry);
    } else {
      // No manifest available: be conservative, don't remove anything.
      continue;
    }

    if (!isGsdOwned) continue;         // Hermes path only: preserve user-owned dirs not in manifest
    if (retainedNames.has(entry)) continue; // GSD-owned and in retain set
    try {
      platformRemoveSync(entryPath, { recursive: true, force: true }, below);
    } catch (err) {
      process.stderr.write(`surface: failed to prune ${entryPath}: ${(err as Error).message}\n`);
    }
  }
}

/** True when the destination folder of a commands or agents kind is GSD's own, so names get no prefix. */
function isNamespacedKind(kindName: string, kind: ArtifactKind | string, kindPrefix: string): boolean {
  const destSubpath = (typeof kind === 'object' && kind !== null && kind.destSubpath) ? kind.destSubpath : '';
  return runtimeArtifactLayout.isNamespacedByDir(kindName, destSubpath, kindPrefix);
}

/**
 * Each staged file of a commands or agents kind, with the name that it gets in the destination.
 * #1575 / #2103: agent files are renamed .md -> <agentFileExtension> at copy time when the runtime's
 * descriptor declares hostBehaviors.agentFileExtension (e.g. copilot's '.agent.md'), mirroring
 * install-engine.cts's staged-copy loop (`_copyStaged`). Other runtimes keep the staged filename.
 */
function flatDestNames(stagedDir: string, kind: ArtifactKind | string, runtime?: string): [string, string][] {
  const kindName = (typeof kind === 'string') ? kind : kind.kind;
  const kindPrefix = (typeof kind === 'object' && kind !== null) ? kind.prefix : 'gsd-';
  const agentExt = runtime ? runtimeArtifactConversion.agentFileExtensionFor(runtime) : undefined;
  const namespacedByDir = isNamespacedKind(kindName, kind, kindPrefix);
  return fs.readdirSync(stagedDir).filter(f => f.endsWith('.md')).map((file): [string, string] => [
    file,
    agentExt && kindName === 'agents'
      ? file.replace(/\.md$/, agentExt)
      : (kindName === 'agents' || namespacedByDir) ? file : `${kindPrefix}${file.slice(0, -3)}.md`,
  ]);
}

/** The destination folder of a kind, and each path below it that `_syncGsdDir` writes for the staged names. */
function syncedPaths(stagedDir: string, destDir: string, kind: ArtifactKind, runtime: string): string[] {
  if (!fs.existsSync(stagedDir)) return [destDir];
  const names = kind.kind === 'skills' || kind.kind === 'kimi-agents'
    ? fs.readdirSync(stagedDir, { recursive: true }) as string[]
    : flatDestNames(stagedDir, kind, runtime).map(([, destName]) => destName);
  return [destDir, ...names.map((name) => path.join(destDir, name))];
}

/**
 * Sync destination directory from staged source.
 *
 * For 'commands' kind: iterate *.md files in destDir, remove if not in staged set.
 * For 'agents' kind: same, but only remove files starting with 'gsd-' prefix.
 * For 'skills' kind: iterate directories in destDir matching kind.prefix; add missing
 *   by copying recursively; remove dirs not in staged set. Preserves dirs not matching
 *   the prefix (user-owned skills). Pruning is delegated to pruneSkillDirs().
 *
 * For Hermes (empty prefix): uses manifest membership to discriminate GSD-owned vs
 * user-owned dirs. GSD-owned = stem in manifest; removal targets = in manifest AND
 * not in staged set. User-owned (not in manifest) are always preserved.
 */
function _syncGsdDir(stagedDir: string, destDir: string, kind: ArtifactKind | string, manifest?: Map<string, string[]>, runtime?: string, below?: string): void {
  if (!fs.existsSync(stagedDir)) return;
  // Under `gsd_run` each write and removal stays below the install root `below`, links followed.
  platformEnsureDir(destDir, undefined, below);

  // Normalize: allow legacy string context for backward-compat with internal callers
  const kindName = (typeof kind === 'string') ? kind : kind.kind;
  const kindPrefix = (typeof kind === 'object' && kind !== null) ? kind.prefix : 'gsd-';

  if (kindName === 'kimi-agents') {
    // #4211: Kimi's managed tree is `gsd.yaml` + `gsd.md` + `subagents/gsd-*.{yaml,md}`
    // (runtime-artifact-layout.cts kimiAgentsKind), and install copies it
    // RECURSIVELY (_copyStaged in src/install-engine.cts). Surface apply fell
    // through to the flat command/agent branch below, which reads only `*.md`
    // at the top level: the YAML half and the whole subagents/ subtree were
    // dropped, and `gsd.md` was written as `gsdgsd.md` (the flat branch
    // re-applies kind.prefix to a name that already carries it). A surface
    // change could therefore corrupt Kimi's installed artifacts while still
    // reporting success.
    platformCopyTreeSync(stagedDir, destDir, below);

    // Prune GSD-owned files the new surface no longer stages, with exactly the
    // ownership rule install's _removeGsdEntries applies to this kind: the two
    // root files, and `gsd-`-prefixed .yaml/.md under subagents/. Everything
    // else in the directory is user-owned and is preserved.
    const _rootStaged = new Set(fs.readdirSync(stagedDir));
    for (const fileName of ['gsd.yaml', 'gsd.md']) {
      if (!_rootStaged.has(fileName)) {
        try { platformRemoveSync(path.join(destDir, fileName), { force: true }, below); } catch { /* ignore */ }
      }
    }
    const _stagedSubagentsDir = path.join(stagedDir, 'subagents');
    const _destSubagentsDir = path.join(destDir, 'subagents');
    const _stagedSubagents = fs.existsSync(_stagedSubagentsDir)
      ? new Set(fs.readdirSync(_stagedSubagentsDir))
      : new Set<string>();
    if (fs.existsSync(_destSubagentsDir)) {
      for (const entry of fs.readdirSync(_destSubagentsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!entry.name.startsWith('gsd-')) continue;
        if (!entry.name.endsWith('.yaml') && !entry.name.endsWith('.md')) continue;
        if (_stagedSubagents.has(entry.name)) continue;
        try { platformRemoveSync(path.join(_destSubagentsDir, entry.name), { force: true }, below); } catch { /* ignore */ }
      }
    }
    return;
  }

  if (kindName === 'skills') {
    // Skills kind: work with directories, not files.
    // Each staged entry is a directory named ${prefix}${stem}.
    const stagedDirs = new Set<string>(
      fs.readdirSync(stagedDir).filter(entry => {
        return fs.statSync(path.join(stagedDir, entry)).isDirectory();
      })
    );

    // Copy missing dirs from staged to dest (always overwrite to ensure content is current)
    for (const dirName of stagedDirs) {
      const destSubDir = path.join(destDir, dirName);
      platformCopyTreeSync(path.join(stagedDir, dirName), destSubDir, below);
    }

    // Prune GSD-owned dirs that are no longer in the staged set.
    // pruneSkillDirs() is the single point of truth for this logic.
    pruneSkillDirs(destDir, stagedDirs, kindPrefix, manifest, below);
  } else {
    // commands / agents kind: mirror installRuntimeArtifacts (_copyStaged /
    // _removeGsdEntries in bin/install.js) so surface produces the SAME files as a
    // fresh install (#816). Flat command dirs (opencode/cursor/augment/kilo) take
    // the gsd- prefix on copy; namespaced command dirs (commands/gsd) and agents
    // keep their staged names. Copying staged names verbatim previously diverged
    // from install and orphaned the installed gsd-*.md files, and the unscoped
    // prune deleted user-owned command files.
    //
    // Single source of truth: runtimeArtifactLayout.isNamespacedByDir (#2871
    // Phase 2 review finding — this rule previously drifted independently
    // across install-engine.cts / surface.cts / runtime-artifact-layout.cts).
    const namespacedByDir = isNamespacedKind(kindName, kind, kindPrefix);

    const stagedDestNames = new Set<string>();
    for (const [file, destName] of flatDestNames(stagedDir, kind, runtime)) {
      platformCopyFileSync(path.join(stagedDir, file), path.join(destDir, destName), undefined, below);
      stagedDestNames.add(destName);
    }

    // Prune stale GSD-owned files not in the staged set, preserving user-owned files
    // (mirrors install's prefix-scoped _removeGsdEntries):
    //   - agents: only gsd-* are GSD-owned (copilot: gsd-*.agent.md)
    //   - flat command dirs: only `${kindPrefix}`-prefixed are GSD-owned
    //   - namespaced command dirs: the whole dir is GSD-owned
    const shouldPruneAgents = !(kindName === 'agents' && (!manifest || manifest.size === 0));
    if (shouldPruneAgents) {
      for (const file of fs.readdirSync(destDir).filter(f => f.endsWith('.md'))) {
        if (kindName === 'agents' && !file.startsWith('gsd-')) continue;
        if (kindName === 'commands' && !namespacedByDir && kindPrefix && !file.startsWith(kindPrefix)) continue;
        if (!stagedDestNames.has(file)) {
          try { platformRemoveSync(path.join(destDir, file), {}, below); } catch { /* ignore */ }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/**
 * List the currently enabled and disabled skills with token cost.
 *
 * Token cost = sum of description lengths ÷ 4 (mirrors audit script).
 * Descriptions are read from the install source (findInstallSourceRoot).
 */
function listSurface(runtimeConfigDir: string, manifest: Map<string, string[]> | object, clusterMap?: ClusterMap | Record<string, string[]>, registry?: { capabilityClusters?: Record<string, string[]>; profileMembership?: Record<string, { tier: string; profiles: string[] }> }): { enabled: string[]; disabled: string[]; tokenCost: number } {
  const skillManifest = normalizeSkillManifest(runtimeConfigDir, manifest);
  const resolved = resolveSurface(runtimeConfigDir, skillManifest, clusterMap, registry);

  // All known stems from manifest (exclude _calls_agents_ meta keys)
  const allStems: string[] = [];
  for (const [key] of skillManifest) {
    if (!key.startsWith('_calls_agents_')) allStems.push(key);
  }

  const enabledSet = resolved.skills instanceof Set ? resolved.skills : new Set(allStems);

  const enabled = allStems.filter(s => enabledSet.has(s)).sort();
  const disabled = allStems.filter(s => !enabledSet.has(s)).sort();

  // Compute token cost by reading descriptions from the install source
  const srcCommandsDir = findInstallSourceRoot(runtimeConfigDir);
  let tokenCost = 0;
  for (const stem of enabled) {
    const filePath = path.join(srcCommandsDir, `${stem}.md`);
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const descMatch = content.match(/^description:\s*(.+)$/m);
      if (descMatch) {
        tokenCost += Math.ceil(descMatch[1].trim().length / 4);
      }
    } catch { /* ignore */ }
  }

  return { enabled, disabled, tokenCost };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export = {
  readSurface,
  writeSurface,
  resolveSurface,
  applySurface,
  listSurface,
  // Exported for testing and for callers that need stand-alone pruning
  pruneSkillDirs,
  _syncGsdDir,
  MANIFEST_RECORD_WARNINGS,
};
