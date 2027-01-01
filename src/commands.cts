/**
 * Commands — Standalone utility commands
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/commands.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only strict types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizeEol } from './text-lines.cjs';
import { execGit, GIT_LOCATION_ENV_VARS, platformWriteSync, platformReadSync, platformEnsureDir, isSpawnTimeout, retryRenameSync, platformWriteInPlaceSync, platformAssertWritable, shellSingleQuote } from './shell-command-projection.cjs';
import { withGitConfig } from './read-only-git-env.cjs';
import { escapeRegex } from './pattern.cjs';
import { advisorHostModifiers } from './session-advisor.cjs';
import { commitTimeoutMs } from './git-commit-timeout.cjs';
import { stripInsertedMarker } from './phase-entry-grammar.cjs';
import { recordManifestFileHashes, tryFileHash, type RewrittenFile } from './install-manifest-record.cjs';
import { locateFrontmatterFence, type LocateFrontmatterFenceOptions } from './frontmatter-fence.cjs';
import { requireSafePath, sanitizeForDisplay, tryWithinRoot, tryWithinRootLexical, assertWithinRoot, isContainedIn, resolveThroughAncestor, PathAcceptance } from './security.cjs';
import { namesGitEntry } from './write-target.cjs';
import { maskIfSecret } from './secrets.cjs';
import { requirePlanningArtifactPath, resolveProjectContext, requireProjectContext, probeOwnRepository, readRootGitEntry, wholeGitPath, type ProjectContext } from './project-context.cjs';
import { isSubRepoShell, silentCheckout, silentListedRepositories, silentText, subReposProblem } from './gate-evaluation-scope.cjs';
import { addWithExclusions, heldSilentFolder, literalPathspec, silentEntryExclusions } from './git-base-branch.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { output, ERROR_REASON } = ioMod;
// Explicitly annotated so TypeScript applies never-return control-flow narrowing.
// See the identical note in check-command-router.cts: a destructured const carries no
// type annotation, so TS will not narrow after `error(...)` without this.
const error: typeof ioMod.error = ioMod.error;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import configLoaderMod = require('./config-loader.cjs');
const { loadConfig, isGitIgnored } = configLoaderMod;
import { readSubRepoNames } from './gate-evaluation-scope.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import coreUtilsMod = require('./core-utils.cjs');
const { toPosixPath, generateSlugInternal, extractOneLinerFromBody } = coreUtilsMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdMod = require('./phase-id.cjs');
const {
  customPhaseQuery,
  customDirectoryOwner,
  isCustomPhaseId,
  normalizePhaseName,
  comparePhaseNum,
  extractPhaseToken,
  PHASE_NUMBER_TOKEN_SOURCE,
  isSentinelPhaseId,
  renderPhaseBranchName,
  parsePhaseId,
  renderPhaseId,
  phaseHeadingPrefixSrcFor,
  PHASE_HEADING_BASELINE,
} = phaseIdMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseIdDisplayMod = require('./phase-id-display.cjs');
const { renderBracketMilestoneDisplay } = phaseIdDisplayMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocatorMod = require('./phase-locator.cjs');
const { phaseDirectoryOptions, getArchivedPhaseDirs, findPhaseInternal, listMilestonePhaseDirs } = phaseLocatorMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import roadmapParserMod = require('./roadmap-parser.cjs');
const { extractCurrentMilestone, stripShippedMilestones: _stripShippedMilestones, getMilestoneInfo, getRoadmapPhaseInternal } = roadmapParserMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningScopeMod = require('./planning-scope.cjs');
const { SCOPE } = planningScopeMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import modelResolverMod = require('./model-resolver.cjs');
const { computeProfileTier, resolveModelOverride, resolveModelInternal, resolveTierInternal, resolveModelForTier, resolveProviderEscalation, resolveEffortInternal, resolveFastModeInternal, resolveEffortForTier, resolveGranularityInternal, assertValidGranularityOverride } = modelResolverMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import agentCommandRouterMod = require('./agent-command-router.cjs');
const { AGENT_FAILURE_CLASSES } = agentCommandRouterMod;
import { renderEffortForRuntime, renderEffortArgv, RUNTIMES_WITH_FAST_MODE, isAnthropicFlavoredModel } from './model-catalog.cjs';
// #3243 (ADR-2313 D7) — the Codex `.toml` sync's typed IR: parse/render/strip
// primitives moved from agent-install-check.cts's Phase-2 parsing into this
// leaf so both consumers share one block-range detector. See
// codex-agent-toml.cts's module header for the reader/writer reconciliation.
import { parseCodexAgentToml, renderCodexAgentToml, stripModel, stripReasoningEffort } from './codex-agent-toml.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import hostIntegrationMod = require('./host-integration.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planningWorkspace = require('./planning-workspace.cjs');
const { planningDir, planningPaths, todosDir, resolvePhaseIdConvention } = planningWorkspace;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import frontmatter = require('./frontmatter.cjs');
const { extractFrontmatter, stripFrontmatter, agentScalarNeedsDoubleQuoting, escapeDoubleQuotedScalar, FRONTMATTER_UNPARSEABLE } = frontmatter;
import { maskFencedLines, stateFieldValue } from './state-document.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import modelProfiles = require('./model-profiles.cjs');
const { MODEL_PROFILES, VALID_PHASE_TYPES } = modelProfiles;
import { formatGsdSlash, resolveRuntime } from './runtime-slash.cjs';
import { realClock } from './clock.cjs';
import { clampPercent, renderProgressBar } from './phase-lifecycle.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import planScanMod = require('./plan-scan.cjs');
const { scanPhasePlans } = planScanMod;
// #5060: Phase Status Module — the single owner of "what state is phase P
// in?" (ADR-5057 §1/§2). Replaces this file's own precedence ladder and
// determinePhaseStatus derivation.
import { phaseStatus, toDisplayLabel, foldPhaseStatuses, PHASE_STATUS } from './phase-status.cjs';
import type { PhaseStatus } from './phase-status.cjs';
// #5118: an aggregate over a refused verification report fails through the owner.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import verificationMod = require('./verification.cjs');
const { failOnVerificationStatusError, firstStatusError } = verificationMod;

/** The effort-sync line editors' fence reading: a block behind a preamble is still edited (#3706). */
const EFFORT_SYNC_FENCE: LocateFrontmatterFenceOptions = Object.freeze({ allowPreamble: true });

/** Prefer the Claude agents beside the running local install over the global home. */
function claudeEffortAgentsDir(explicitDir?: string): string {
  if (explicitDir) return path.join(explicitDir, 'agents');

  // Compiled commands.cjs lives at <configDir>/gsd-core/bin/lib. In a source
  // checkout the same path leads to the repository root, where no install
  // manifest exists; keep the existing global fallback in that case.
  const configDir = path.resolve(__dirname, '..', '..', '..');
  try {
    const manifestPath = path.join(configDir, 'gsd-file-manifest.json');
    if (fs.lstatSync(manifestPath).isFile()) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const migrations = require('./installer-migrations.cjs') as {
        readInstallManifest(dir: string): { runtime: string | null; scope: string | null };
      };
      const manifest = migrations.readInstallManifest(configDir);
      if (manifest.runtime === 'claude' && manifest.scope === 'local') {
        return path.join(configDir, 'agents');
      }
    }
  } catch { /* an absent or unreadable manifest retains the global fallback */ }

  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { getGlobalConfigDir } = require('./runtime-homes.cjs') as { getGlobalConfigDir(runtime: string): string };
  return path.join(getGlobalConfigDir('claude'), 'agents');
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface ArchivedPhaseDir {
  name: string;
  fullPath: string;
  milestone: string | null;
}

interface PhaseProgress {
  number: string;
  display_id?: string;
  name: string;
  plans: number;
  summaries: number;
  status: string;
}

interface BracketPhaseDirProjection {
  number: string;
  display_id: string;
  name: string;
}

/**
 * Project one canonical bracket directory onto its display identity and slug.
 *
 * The identity is deliberately obtained only through parsePhaseId/renderPhaseId;
 * this helper owns no second bracket grammar. Callers invoke it only after the
 * project's resolved convention is exactly `bracket`.
 */
function bracketPhaseDirProjection(dir: string): BracketPhaseDirProjection {
  const id = parsePhaseId(dir);
  const number = id.subphase ? `${id.phase}.${id.subphase}` : id.phase;
  const identityPrefix = `${id.project}.${id.milestone}-${number}`;
  const slug = dir.slice(identityPrefix.length).replace(/^-/, '');
  return {
    number,
    display_id: renderPhaseId(id),
    name: slug ? slug.replace(/-/g, ' ') : '',
  };
}

function recoverBracketPhaseName(dir: string, phaseToken: string): string {
  const tokenBoundary = `-${phaseToken}`;
  const tokenOffset = dir.indexOf(tokenBoundary);
  if (tokenOffset === -1) return '';
  const afterToken = dir.slice(tokenOffset + tokenBoundary.length).replace(/^-/, '');
  return afterToken ? afterToken.replace(/-/g, ' ') : '';
}

interface GroupFilesBySubrepoResult {
  grouped: Record<string, string[]>;
  unmatched: string[];
}

interface WebsearchOptions {
  limit?: number;
  freshness?: string;
}

interface ScaffoldOptions {
  phase?: string;
  name?: string;
  /** `phase-dir` only: also write `.gitkeep` (#7877). */
  gitkeep?: boolean;
}

interface CommitToSubrepoRepoResult {
  committed: boolean;
  hash: string | null;
  files: string[];
  reason?: string;
  error?: string;
  /** #3886: true when the repo's git commit was timeout-killed (reason commit_timeout). */
  timed_out?: boolean;
}

interface EffortSyncChange {
  agent: string;
  // #3533 (10d) / #3706: from === null means the key was ABSENT; from === ''
  // means the key was PRESENT with an empty value. Collapsing both to null
  // would make "no key" and "empty key" indistinguishable in sync output.
  from: string | null;
  // #3533 (10d): to === null is the typed IR for omission (inherit strips the key).
  to: string | null;
}

function cmdGenerateSlug(text: string | undefined, raw: boolean): void {
  if (!text) {
    error('text required for slug generation');
  }

  // #3883 (ADR-3473 §8.3): delegate to the canonical slug formula
  // (generateSlugInternal, core-utils.cts) instead of re-implementing it —
  // this call site previously diverged from it (Cyrillic collapsed to "",
  // and truncation could leave a trailing hyphen; #2848/#2849).
  const slug = coreUtilsMod.generateSlugInternal(text) ?? '';

  const result = { slug };
  output(result, raw, slug);
}

function cmdCurrentTimestamp(format: string | undefined, raw: boolean): void {
  const now = new Date(realClock.now());
  let result: string;

  switch (format) {
    case 'date':
      result = now.toISOString().split('T')[0];
      break;
    case 'filename':
      result = now.toISOString().replace(/:/g, '-').replace(/\..+/, '');
      break;
    case 'full':
    default:
      result = now.toISOString();
      break;
  }

  output({ timestamp: result }, raw, result);
}

function cmdListTodos(ctx: ProjectContext, area: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdListTodos');
  const cwd = ctx.projectRoot;
  // #4256: todos are root-scoped shared state — resolve via todosDir(cwd),
  // never planningDir(cwd) (workstream-scoped), or the listing goes empty
  // under a workstream.
  const pendingDir = path.join(todosDir(ctx), 'pending');

  let count = 0;
  const todos: Array<{ file: string; created: string; title: string; area: string; path: string; severity?: string }> = [];

  try {
    const files = fs.readdirSync(pendingDir).filter(f => f.endsWith('.md'));

    for (const file of files) {
      const content = platformReadSync(path.join(pendingDir, file));
      if (content === null) continue;
      const createdMatch = content.match(/^created:\s*(.+)$/m);
      const titleMatch = content.match(/^title:\s*(.+)$/m);
      const areaMatch = content.match(/^area:\s*(.+)$/m);
      // #2337: surface severity when present. Omit the key entirely for todos
      // with no severity line so existing consumers of this JSON are unaffected.
      const severityMatch = content.match(/^severity:\s*(.+)$/m);

      const todoArea = areaMatch ? areaMatch[1].trim() : 'general';

      // Apply area filter if specified
      if (area && todoArea !== area) continue;

      count++;
      todos.push({
        file,
        created: createdMatch ? createdMatch[1].trim() : 'unknown',
        title: titleMatch ? titleMatch[1].trim() : 'Untitled',
        area: todoArea,
        path: toPosixPath(path.relative(cwd, path.join(pendingDir, file))),
        ...(severityMatch ? { severity: severityMatch[1].trim() } : {}),
      });
    }
  } catch { /* intentionally empty */ }

  const result = { count, todos };
  output(result, raw, count.toString());
}

/**
 * List captured seeds from .planning/seeds/SEED-*.md for browsing/audit (#441).
 *
 * Unlike audit.scanSeeds (which returns only *unimplemented* seeds for the
 * milestone surface), this lists seeds of every status with the richer fields a
 * human audit needs (scope, trigger, planted date). An optional case-insensitive
 * status filter narrows the set. Seed content is user-controlled, so every
 * displayed field is passed through sanitizeForDisplay and each file path is
 * validated with requireSafePath before reading. Read-only — never mutates.
 */
/**
 * Seed id grammars. `SEED-YYMMDD-xxx` (date + 3 base36 chars, the shape
 * `.planning/quick/` uses) is what plant-seed has minted since #4378 removed
 * the shared `wc -l` counter; `SEED-NNN` is the legacy counter form, which
 * keeps parsing forever — existing seeds must never lose their identity.
 *
 * Known (theoretical, documented-not-fixed per #4378 review): a frontmatter-less
 * legacy file whose counter is exactly 6 digits and whose slug opens with
 * exactly 3 base36 chars parses as new-format. Requires a counter >= 100000 AND
 * a missing frontmatter id; with frontmatter the legacy id always wins.
 */
const CANONICAL_SEED_ID_RE = /^SEED-(?:\d{6}-[a-z0-9]{3}|\d+)$/i;
const SEED_ID_PREFIX_RE = /^(SEED-(?:\d{6}-[a-z0-9]{3}|\d+))/i;
const SEED_SLUG_RE = /^SEED-(?:\d{6}-[a-z0-9]{3}|\d+)-(.+)$/i;

/**
 * Derive the canonical `{ seed_id, slug }` from a seed filename stem and the
 * frontmatter `id:` value. Pure (no I/O) so it can be property-tested directly.
 *
 * seed_id: frontmatter `id:` when it matches a seed id grammar (`SEED-YYMMDD-xxx`
 * or legacy `SEED-NNN`), else the id prefix of the filename (`SEED-…-<slug>`),
 * else the whole stem. The prefix fallback must keep the FULL new-format id —
 * truncating at the date gives every same-day seed the same id (#4378).
 * slug: the descriptive remainder after the id, else the stem with a leading
 * `SEED-` stripped. `rawFmId` is `unknown` because frontmatter values are not
 * guaranteed strings.
 */
function deriveSeedIdentity(stem: string, rawFmId: unknown): { seed_id: string; slug: string } {
  const fmId = typeof rawFmId === 'string' ? rawFmId.trim() : '';
  let seedId: string;
  if (CANONICAL_SEED_ID_RE.test(fmId)) {
    seedId = fmId;
  } else {
    const prefixMatch = stem.match(SEED_ID_PREFIX_RE);
    seedId = prefixMatch ? prefixMatch[1] : stem;
  }
  const slugMatch = stem.match(SEED_SLUG_RE);
  const slug = slugMatch ? slugMatch[1] : stem.replace(/^SEED-/i, '');
  return { seed_id: seedId, slug };
}

function cmdListSeeds(ctx: ProjectContext, statusFilter: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdListSeeds');
  const cwd = ctx.projectRoot;
  const planDir = planningDir(ctx);
  const seedsDir = path.join(planDir, 'seeds');
  const wantStatus = statusFilter ? statusFilter.trim().toLowerCase() : null;

  const seeds: Array<{
    seed_id: string; slug: string; status: string; scope: string;
    trigger_when: string; planted: string; title: string; path: string;
    outcome_kind: string; outcome_ref: string; outcome: string;
  }> = [];
  const summary: Record<string, number> = {};

  // Frontmatter values are not guaranteed to be scalars: extractFrontmatter
  // yields {} for a bare `key:` line and an array for `key: [a, b]`. Coerce every
  // read to a string so one malformed seed cannot crash the whole audit list
  // (`.toLowerCase()` on a non-string throws) or leak a raw object/array into the
  // JSON contract. Mirrors the existing `typeof fm.id === 'string'` guard below.
  const fmStr = (v: unknown): string => (typeof v === 'string' ? v : '');
  // `outcome_ref` is a requirement id or a phase number; a bare number may arrive as a number.
  const fmRef = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) ? String(v) : fmStr(v));

  let files: fs.Dirent[];
  try {
    files = fs.readdirSync(seedsDir, { withFileTypes: true });
  } catch {
    // No seeds dir (or unreadable) — an empty, non-error result. The seed dir is
    // created lazily by the first plant-seed, so absence is the normal zero case.
    output({ count: 0, seeds: [], summary: {} }, raw, '0');
    return;
  }

  for (const entry of files) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith('SEED-') || !entry.name.endsWith('.md')) continue;

    let safeFilePath: string;
    try {
      safeFilePath = requireSafePath(path.join(seedsDir, entry.name), planDir, 'seed file', PathAcceptance.AbsoluteInsideRoot);
    } catch {
      continue;
    }
    const rawContent = platformReadSync(safeFilePath);
    if (rawContent === null) continue;
    // #4647: normalize at the read boundary, as `audit.scanSeeds` does. A CRLF-written seed otherwise parsed
    // with no frontmatter here, so `list-seeds` showed a closed seed as `dormant` while `audit-open` skipped it.
    const content = normalizeEol(rawContent);

    const fm = extractFrontmatter(content, safeFilePath) as Record<string, unknown>;
    const status = (fmStr(fm.status) || 'dormant').toLowerCase().trim() || 'dormant';

    // Match on the raw lowercased status (both sides already normalized);
    // sanitizeForDisplay is for output, not comparison.
    if (wantStatus && status !== wantStatus) continue;

    // Canonical seed ids are `SEED-YYMMDD-xxx` (frontmatter `id:`, what
    // plant-seed has minted since #4378) or legacy `SEED-NNN`; deriveSeedIdentity
    // owns that grammar. Fall back to the id prefix of the filename, then to the
    // whole stem. The descriptive remainder of the filename (`SEED-…-<slug>.md`)
    // is the slug.
    const stem = path.basename(entry.name, '.md');
    const { seed_id: seedId, slug } = deriveSeedIdentity(stem, fm.id);

    let title = sanitizeForDisplay(fmStr(fm.title).slice(0, 100));
    if (!title) {
      const headingMatch = content.match(/^#\s*(.+)$/m);
      if (headingMatch) title = sanitizeForDisplay(headingMatch[1].trim().slice(0, 100));
    }

    const safeStatus = sanitizeForDisplay(status);
    summary[safeStatus] = (summary[safeStatus] || 0) + 1;

    seeds.push({
      seed_id: sanitizeForDisplay(seedId),
      slug: sanitizeForDisplay(slug),
      status: safeStatus,
      scope: sanitizeForDisplay(fmStr(fm.scope) || 'unknown'),
      trigger_when: sanitizeForDisplay(fmStr(fm.trigger_when)),
      planted: sanitizeForDisplay(fmStr(fm.planted)),
      title,
      path: toPosixPath(path.relative(cwd, safeFilePath)),
      // #4647: what a closed seed became, as fields a tool can join on. Empty for an open seed.
      outcome_kind: sanitizeForDisplay(fmStr(fm.outcome_kind)),
      outcome_ref: sanitizeForDisplay(fmRef(fm.outcome_ref)),
      outcome: sanitizeForDisplay(fmStr(fm.outcome)),
    });
  }

  // Stable order: by seed_id so output is deterministic across filesystems.
  seeds.sort((a, b) => a.seed_id.localeCompare(b.seed_id));

  output({ count: seeds.length, seeds, summary }, raw, seeds.length.toString());
}

function cmdVerifyPathExists(ctx: ProjectContext, targetPath: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyPathExists');
  const cwd = ctx.projectRoot;
  if (!targetPath) {
    error('path required for verification');
  }

  // Reject null bytes and validate path does not contain traversal attempts
  if (targetPath.includes('\0')) {
    error('path contains null bytes');
  }

  const fullPath = path.isAbsolute(targetPath) ? targetPath : path.join(cwd, targetPath);

  try {
    const stats = fs.statSync(fullPath);
    const type = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other';
    const result = { exists: true, type };
    output(result, raw, 'true');
  } catch {
    const result = { exists: false, type: null };
    output(result, raw, 'false');
  }
}

function cmdHistoryDigest(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdHistoryDigest');
  const phasesDir = planningPaths(ctx).phases;
  const digest: {
    phases: Record<string, { name: string; provides: Set<string> | string[]; affects: Set<string> | string[]; patterns: Set<string> | string[] }>;
    decisions: Array<{ phase: string; decision: string }>;
    tech_stack: Set<string> | string[];
  } = { phases: {}, decisions: [], tech_stack: new Set() };

  // Collect all phase directories: archived + current
  const allPhaseDirs: Array<{ name: string; fullPath: string; milestone: string | null }> = [];

  // Add archived phases first (oldest milestones first)
  const archived = getArchivedPhaseDirs(ctx) as ArchivedPhaseDir[];
  for (const a of archived) {
    allPhaseDirs.push({ name: a.name, fullPath: a.fullPath, milestone: a.milestone });
  }

  // Add current phases
  if (fs.existsSync(phasesDir)) {
    try {
      const currentDirs = fs.readdirSync(phasesDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !coreUtilsMod.isRemovalLeftover(e.name))
        .map(e => e.name)
        .sort();
      for (const dir of currentDirs) {
        allPhaseDirs.push({ name: dir, fullPath: path.join(phasesDir, dir), milestone: null });
      }
    } catch { /* intentionally empty */ }
  }

  if (allPhaseDirs.length === 0) {
    digest.tech_stack = [];
    output(digest, raw, undefined);
    return;
  }

  try {
    for (const { name: dir, fullPath: dirPath } of allPhaseDirs) {
      // #3183: canonical summary set (root+nested) from the single owner.
      // This call also opens every plan file's frontmatter to check
      // superseded status even though cmdHistoryDigest never uses planFiles
      // or the superseded distinction — that per-phase-dir cost is accepted
      // deliberately (correctness/single-ownership over micro-optimization;
      // summaryFiles itself is not superseded-filtered either way). Do not
      // "optimize" this back into a second hand-rolled summary derivation.
      const summaries = scanPhasePlans(dirPath).summaryFiles;

      for (const summary of summaries) {
        const summaryFilePath = path.join(dirPath, summary);
        const content = platformReadSync(summaryFilePath);
        if (content === null) continue;
        try {
          const fm = extractFrontmatter(content, summaryFilePath) as Record<string, unknown>;

          const phaseNum = (fm['phase'] as string) || dir.split('-')[0];

          if (!digest.phases[phaseNum]) {
            digest.phases[phaseNum] = {
              name: (fm['name'] as string) || dir.split('-').slice(1).join(' ') || 'Unknown',
              provides: new Set<string>(),
              affects: new Set<string>(),
              patterns: new Set<string>(),
            };
          }

          // Merge provides
          const depGraph = fm['dependency-graph'] as Record<string, string[]> | undefined;
          if (depGraph && depGraph['provides']) {
            depGraph['provides'].forEach((p: string) => (digest.phases[phaseNum].provides as Set<string>).add(p));
          } else if (fm['provides']) {
            (fm['provides'] as string[]).forEach((p: string) => (digest.phases[phaseNum].provides as Set<string>).add(p));
          }

          // Merge affects
          if (depGraph && depGraph['affects']) {
            depGraph['affects'].forEach((a: string) => (digest.phases[phaseNum].affects as Set<string>).add(a));
          }

          // Merge patterns
          if (fm['patterns-established']) {
            (fm['patterns-established'] as string[]).forEach((p: string) => (digest.phases[phaseNum].patterns as Set<string>).add(p));
          }

          // Merge decisions
          if (fm['key-decisions']) {
            (fm['key-decisions'] as string[]).forEach((d: string) => {
              digest.decisions.push({ phase: phaseNum, decision: d });
            });
          }

          // Merge tech stack
          const techStack = fm['tech-stack'] as { added?: Array<string | { name: string }> } | undefined;
          if (techStack && techStack['added']) {
            techStack['added'].forEach((t: string | { name: string }) => (digest.tech_stack as Set<string>).add(typeof t === 'string' ? t : t.name));
          }

        } catch {  
          // Skip malformed summaries
        }
      }
    }

    // Convert Sets to Arrays for JSON output
    Object.keys(digest.phases).forEach(p => {
      digest.phases[p].provides = [...(digest.phases[p].provides as Set<string>)];
      digest.phases[p].affects = [...(digest.phases[p].affects as Set<string>)];
      digest.phases[p].patterns = [...(digest.phases[p].patterns as Set<string>)];
    });
    digest.tech_stack = [...(digest.tech_stack as Set<string>)];

    output(digest, raw, undefined);
  } catch (e) {
    error('Failed to generate history digest: ' + (e as Error).message);
  }
}

function cmdResolveModel(ctx: ProjectContext, agentType: string | undefined, raw: boolean, fallbackAgent?: string): void {
  requireProjectContext(ctx, 'cmdResolveModel');
  if (!agentType) {
    error('agent-type required');
  }

  const config = loadConfig(ctx);
  const profile = (config['model_profile'] as string) || 'balanced';

  // #6213: a hinted executor with no model_overrides entry and no catalog tier would otherwise
  // resolve to the generic profile alias. With `--fallback-agent <catalog role>` it resolves as
  // that role instead. The fallback must be an own key of MODEL_PROFILES, else the flag is ignored.
  const agentModelsMap = MODEL_PROFILES as Record<string, unknown>;
  // An override counts only when resolveModelInternal would actually use it (non-empty, mappable);
  // an empty or unusable entry must not block the fallback.
  const hasUsableOverride = resolveModelOverride(config, agentType) !== null;
  let resolveAs = agentType;
  let appliedFallback: string | null = null;
  if (
    typeof fallbackAgent === 'string' && fallbackAgent.length > 0 &&
    Object.hasOwn(agentModelsMap, fallbackAgent) &&
    !hasUsableOverride && computeProfileTier(config, agentType) === null
  ) {
    resolveAs = fallbackAgent;
    appliedFallback = fallbackAgent;
  }

  const model = resolveModelInternal(ctx, resolveAs);
  // The effort belongs to the hinted agent, not to the fallback role whose model it borrows.
  const effort = resolveEffortInternal(ctx, agentType);

  // Own-property guard: agentType is an unvalidated CLI positional, so a
  // prototype-chain value ("toString", "constructor") would otherwise return
  // an inherited truthy member from this plain object and misreport a
  // genuinely unknown agent as known (unknown_agent dropped from the result).
  const agentModels = Object.hasOwn(agentModelsMap, resolveAs) ? agentModelsMap[resolveAs] : undefined;
  // #2229: `tier` is additive — existing keys and their values are untouched, so
  // every `--pick model` / `--pick profile` / `--raw` consumer is unaffected. It
  // exists because the model id is deliberately blank under resolve_model_ids:"omit",
  // which leaves a tier-sensitive guard with nothing to read.
  const tier = resolveTierInternal(ctx, resolveAs);
  const result = agentModels
    ? { model, profile, effort, tier }
    : { model, profile, effort, tier, unknown_agent: true };
  const payload: Record<string, unknown> = appliedFallback ? { ...result, fallback_agent: appliedFallback } : { ...result };
  // #6208: report an active Claude Code advisor; absent otherwise so existing payloads are unchanged.
  const hostModifiers = advisorHostModifiers(ctx);
  if (hostModifiers) payload['host_modifiers'] = hostModifiers;
  output(payload, raw, model);
}

function cmdResolveGranularity(ctx: ProjectContext, phaseType: string | undefined, raw: boolean, override?: string): void {
  requireProjectContext(ctx, 'cmdResolveGranularity');
  if (!phaseType) {
    error('phase-type required');
  }
  assertValidGranularityOverride(override, error);
  const granularity = resolveGranularityInternal(ctx, phaseType, override);
  const result = (VALID_PHASE_TYPES).has(phaseType)
    ? { granularity, phase_type: phaseType }
    : { granularity, phase_type: phaseType, unknown_phase_type: true };
  output(result, raw, granularity);
}

/**
 * #443 — Superset execution query: model + unified effort + fast_mode.
 *
 * Emits JSON:
 *   { model, profile, effort, effort_rendered, effort_param, effort_propagation,
 *     fast_mode, fast_mode_supported, [unknown_agent] }
 *
 * Flags: --effort <level>, --fast-mode <true|false>, --attempt <n>,
 *        --failure-class <class> (#2296), --host <runtime-id> (#2481)
 */
function cmdResolveExecution(ctx: ProjectContext, agentType: string | undefined, raw: boolean, opts?: { effortOverride?: string; fastModeOverride?: boolean; attempt?: number; failureClass?: string; host?: string }): void {
  requireProjectContext(ctx, 'cmdResolveExecution');
  if (!agentType) {
    error('agent-type required');
  }

  opts = opts || {};
  const config = loadConfig(ctx);
  const profile = (config['model_profile'] as string) || 'balanced';
  // #2068: resolve the model per-attempt so dynamic_routing ESCALATES the MODEL
  // (heavy tier) alongside effort. The FIRST-spawn tier now comes from
  // resolveModelInternal's own dynamic_routing step (#4505), so the absent-attempt
  // branch below reaches it too — this gate is only about escalation.
  let model = (opts.attempt !== undefined && opts.attempt !== null)
    ? resolveModelForTier(ctx, agentType, opts.attempt)
    : resolveModelInternal(ctx, agentType);

  // #2296: when the caller reports WHY the previous attempt failed, consult the
  // provider-escalation ladder. Only a quota/rate-limit class warrants it — a
  // heavier tier on the same throttled provider is still throttled, so this
  // ladder swaps providers instead. Gated on an explicit --failure-class so the
  // JSON contract is byte-identical for every existing caller.
  let escalation: Record<string, unknown> | undefined;
  if (opts.failureClass !== undefined) {
    const applicable = opts.failureClass === AGENT_FAILURE_CLASSES.QUOTA_EXCEEDED;
    const resolved = resolveProviderEscalation(ctx, agentType, opts.attempt, applicable);
    if (resolved.escalated) model = resolved.to;
    escalation = { class: opts.failureClass, ...resolved };
  }

  const effortOpts: Record<string, unknown> = {};
  if (typeof opts.effortOverride === 'string') effortOpts['override'] = opts.effortOverride;

  const fastModeOpts: Record<string, unknown> = {};
  if (typeof opts.fastModeOverride === 'boolean') fastModeOpts['override'] = opts.fastModeOverride;

  const effort = (opts.attempt !== undefined && opts.attempt !== null)
    ? resolveEffortForTier(ctx, agentType, opts.attempt)
    : resolveEffortInternal(ctx, agentType, effortOpts);

  const fastMode = resolveFastModeInternal(ctx, agentType, fastModeOpts);

  const runtime = (config['runtime'] as string) || 'claude';
  // #3007: pass the resolved model so the per-model advertised-effort ceiling
  // (CODEX_MODEL_EFFORT) is reachable from this production seam. `model` may
  // be a tier alias or a non-Codex id for other runtimes — that's fine and
  // must not be special-cased here: advertisedCodexEffort() falls back to the
  // family baseline for any id it doesn't recognize.
  const rendered = renderEffortForRuntime(runtime, effort, model);

  const fastModeSupported = RUNTIMES_WITH_FAST_MODE.has(runtime);

  // #3534 (10a): the effective effort — what the installed agent will actually
  // run at. `effort` above is the config cascade; for the claude runtime the
  // per-agent frontmatter key is the source of truth (Claude Code's Agent tool
  // has no per-spawn effort parameter), so the query reads the installed file.
  // An ABSENT key is a real state — the agent follows the session effort
  // ('inherit'), not drift. No file / no frontmatter / any read failure means
  // no evidence: the resolved value is reported, flagged 'resolved' so a
  // consumer can tell evidence from echo. Additive only — every existing key
  // is unchanged.
  let effortEffectiveSource: 'frontmatter' | 'frontmatter-absent' | 'resolved' = 'resolved';
  let effortEffective: string = effort;
  if (runtime === 'claude') {
    try {
      const agentsDirEff = claudeEffortAgentsDir();
      // agentType is an unvalidated CLI positional: keep the read inside the
      // agents dir so `../../x` cannot point it elsewhere (defense in depth —
      // the reflected surface is only a frontmatter effort line). Untrusted
      // input feeding a real read → realpath family (ADR-4650 decision 6).
      const agentPath = assertWithinRoot(`${agentType}.md`, agentsDirEff, 'agent file');
      const agentContent = fs.readFileSync(agentPath, 'utf8');
      // Byte-0 read: the runtime only honors a frontmatter block that opens at
      // byte 0, so a block behind a preamble is not frontmatter to the loader
      // and this reports what the installed agent will actually run at (#5105).
      const fmSpanEff = agentFrontmatterSpan(agentContent);
      if (fmSpanEff) {
        const effortLine = /^effort:[ \t]*(.+?)[ \t]*$/m.exec(fmSpanEff.body);
        if (effortLine) {
          effortEffective = effortLine[1];
          effortEffectiveSource = 'frontmatter';
        } else {
          effortEffective = 'inherit';
          effortEffectiveSource = 'frontmatter-absent';
        }
      }
    } catch { /* no frontmatter evidence — stay on the resolved value */ }
  }

  // Own-property guard: agentType is an unvalidated CLI positional, so a
  // prototype-chain value ("toString", "constructor") would otherwise return
  // an inherited truthy member from this plain object and misreport a
  // genuinely unknown agent as known (unknown_agent dropped from the result).
  const agentModelsMap = MODEL_PROFILES as Record<string, unknown>;
  const agentModels = Object.hasOwn(agentModelsMap, agentType) ? agentModelsMap[agentType] : undefined;
  const result: Record<string, unknown> = {
    model,
    profile,
    effort,
    effort_rendered: rendered.value,
    effort_param: rendered.param,
    effort_propagation: rendered.channel,
    effort_requested: rendered.requested,
    effort_clamped: rendered.clamped,
    effort_clamp_reason: rendered.reason,
    effort_effective: effortEffective,
    effort_effective_source: effortEffectiveSource,
    fast_mode: fastMode,
    fast_mode_supported: fastModeSupported,
  };
  // ADR-1239 amendment (#2481) / ADR-443 path (a): invocation-time effort for a
  // named host. The host's negotiated `effortSurface` decides WHETHER an argument
  // is emitted; the catalog knows the syntax. Absent --host the contract is
  // byte-identical to before, so every existing caller is unaffected.
  if (typeof opts.host === 'string' && opts.host.length > 0) {
    const surface = effortSurfaceForHost(ctx, opts.host);
    const argvRendered = renderEffortArgv(opts.host, effort, surface);
    result['host'] = opts.host;
    result['effort_surface'] = surface;
    result['effort_argv'] = argvRendered.argv;
    result['effort_argv_string'] = argvRendered.argv.join(' ');
    result['effort_argv_value'] = argvRendered.value;
  }

  if (!agentModels) result['unknown_agent'] = true;
  if (escalation) result['escalation'] = escalation;
  output(result, raw, effort);
}

/**
 * ADR-1239 amendment (#2481) — resolve a host's negotiated `effortSurface`.
 *
 * Reads the host's runtime descriptor from the generated capability registry and
 * runs it through the Host-Integration negotiation so the trust-boundary invariant
 * applies here exactly as everywhere else: an unknown host, a missing axis, or the
 * `undocumented` sentinel all degrade to the safe floor rather than being trusted.
 * Never throws — a lookup failure yields `'none'`, which renders no argument.
 *
 * On the module's export surface for #4255: the reviewer-lane effort resolver renders a lane's own
 * configured level through this same negotiation, so a lane can never emit an argument for a host
 * whose negotiated surface does not accept one. One negotiation, both channels — a second copy in
 * the lane path is exactly how the two would drift.
 */
function effortSurfaceForHost(ctx: ProjectContext, host: string): string {
  requireProjectContext(ctx, 'effortSurfaceForHost');
  try {
    // Mirrors the lazy-require pattern from runtime-slash.cts §runtimeSlash —
    // capability-registry.cjs is generated and carries no type declarations.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { runtimes } = require('./capability-registry.cjs') as {
      runtimes: Record<string, { runtime?: { hostIntegration?: unknown } }>;
    };
    const declared = runtimes[host]?.runtime?.hostIntegration;
    if (!declared || typeof declared !== 'object') return 'none';
    // The descriptor is untrusted JSON; negotiation applies the trust-boundary
    // invariant (effective ⊆ host-declared ∩ engine-known) and fails closed.
    const negotiated = hostIntegrationMod.negotiateHostCapabilities(declared);
    const surface: unknown = negotiated?.effective?.effortSurface;
    return typeof surface === 'string' ? surface : 'none';
  } catch {
    return 'none';
  }
}

/**
 * The leading frontmatter block of an installed agent file, as the one fence owner
 * (`locateFrontmatterFence`) finds it: `body` is the text between the two fences (the last
 * content line's line ending included), `bodyStart`/`closingStart` bound it, and `eol` is the
 * opening fence's line ending. Null when the file has no closed block. By default a block that
 * does not open at byte 0 is not one, exactly as the runtime that loads the agent reads it;
 * the effort-sync line editors pass `EFFORT_SYNC_FENCE` to edit a block behind a preamble too
 * (#3706 pinned that).
 */
function agentFrontmatterSpan(content: string, options?: LocateFrontmatterFenceOptions): { body: string; bodyStart: number; closingStart: number; eol: '\n' | '\r\n' } | null {
  const fence = locateFrontmatterFence(content, options);
  if (!fence?.closed) return null;
  return { body: content.slice(fence.openEnd, fence.closingStart), bodyStart: fence.openEnd, closingStart: fence.closingStart, eol: fence.eol };
}

/**
 * #488 — Replace or inject the `<key>:` value in YAML frontmatter.
 * Unlike injectEffortFrontmatter (install.js), this overwrites an existing value.
 * #3706: key-parameterised so the same line-editor serves both claude's
 * `effort:` and OpenCode's `variant:`. #3706: all offsets (eol, bodyStart,
 * closingStart) come from the block `agentFrontmatterSpan` found, and the
 * existing-key replace is scoped to the frontmatter span only.
 */
function setFrontmatterKeyLine(content: string, key: string, value: string): string {
  const span = agentFrontmatterSpan(content, EFFORT_SYNC_FENCE);
  if (!span) return content;
  const fmBody = span.body;
  // Both writers of these frontmatter keys — this sync path and the
  // install-side `frontmatterScalar` in runtime-artifact-conversion.cts —
  // now share one escaping rule: quote via `agentScalarNeedsDoubleQuoting` +
  // `escapeDoubleQuotedScalar` (both from frontmatter.cts) rather than each
  // interpolating `value` raw/differently.
  const renderedValue = agentScalarNeedsDoubleQuoting(value) ? `"${escapeDoubleQuotedScalar(value)}"` : value;
  // Every offset and the EOL come from the block the fence owner found (#3706).
  const { eol, bodyStart, closingStart } = span;
  // #3706: key is now generic (not just the literal 'effort'/'variant'
  // callers happen to pass today) — escape it before interpolating into the
  // RegExp so a future caller can't have its key metacharacters reinterpreted.
  const keyLineRe = new RegExp(`^(${escapeRegex(key)}:)[ \\t]*.*$`, 'm');
  if (keyLineRe.test(fmBody)) {
    // #3706: a duplicated `<key>:` line is already invalid YAML, but a
    // non-first-wins reader (last-wins) would otherwise honour a stale
    // second occurrence left behind by a naive single-hit replace, while
    // this function's own single-hit read reports "in sync" — a
    // permanently non-converging state. Use a GLOBAL replace with a
    // first-hit flag so every occurrence collapses to exactly one, IN THE
    // POSITION of the first occurrence (never delete-then-append, which
    // would move the key to the end of the frontmatter and churn every
    // already-generated single-occurrence file).
    const escaped = escapeRegex(key);
    let seen = false;
    const newBody = fmBody.replace(
      new RegExp(`^${escaped}:[ \\t]*.*(\\r?\\n?)`, 'gm'),
      (_m, nl) => {
        if (!seen) {
          seen = true;
          return `${key}: ${renderedValue}${nl}`;
        }
        return '';
      },
    );
    // Replace INSIDE the frontmatter span only: a whole-file /m replace would
    // rewrite an earlier preamble line that happens to start with this key.
    return content.slice(0, bodyStart) + newBody + content.slice(closingStart);
  }
  return content.slice(0, closingStart) + `${key}: ${renderedValue}${eol}` + content.slice(closingStart);
}

/**
 * #3533 (10d) — remove exactly the frontmatter `<key>:` line (and its line
 * ending) so an agent configured for `inherit` carries NO key. Mirrors the
 * codex-agent-toml strip discipline: targeted line removal, EOL-aware, every
 * other byte (comments, sibling keys, the body) untouched.
 * #3706: key-parameterised so the same line-editor serves both claude's
 * `effort:` and OpenCode's `variant:`. #3706: every offset comes from the
 * block `agentFrontmatterSpan` found.
 */
function removeFrontmatterKeyLine(content: string, key: string): string {
  // Scoped to the FIRST frontmatter block (not a whole-file /m match): a
  // preamble or body line starting with `<key>:` (a fenced config example,
  // a thematic-break flanked fragment) must never be the line removed.
  const span = agentFrontmatterSpan(content, EFFORT_SYNC_FENCE);
  if (!span) return content;
  const fmBody = span.body;
  // #3706: same generic-key escape as setFrontmatterKeyLine above.
  const lineRe = new RegExp(`^${escapeRegex(key)}:[ \\t]*.*\\r?\\n?`, 'm');
  if (!lineRe.test(fmBody)) return content;
  // A duplicate `<key>:` mapping key is already invalid YAML (a document with
  // two `effort:`/`variant:` lines does not parse), so this is robustness
  // against a malformed document, not a live corruption path. Still, "a null
  // target means the key must not exist" is an invariant this function must
  // leave true on disk — a non-global replace here would strip only the
  // FIRST occurrence and require a second run to converge. Use a fresh
  // global RegExp for the strip so every occurrence in the frontmatter body
  // is removed in one pass.
  const stripAllRe = new RegExp(`^${escapeRegex(key)}:[ \\t]*.*\\r?\\n?`, 'gm');
  const strippedFm = fmBody.replace(stripAllRe, '');
  return content.slice(0, span.bodyStart) + strippedFm + content.slice(span.closingStart);
}

/** #488 — Replace or inject the `effort:` value in YAML frontmatter. */
function setEffortFrontmatter(content: string, effortValue: string): string {
  return setFrontmatterKeyLine(content, 'effort', effortValue);
}

/** #3533 (10d) — remove exactly the frontmatter `effort:` line (and its line ending). */
function removeEffortFrontmatter(content: string): string {
  return removeFrontmatterKeyLine(content, 'effort');
}

/**
 * #488 — Re-sync effort: frontmatter in all installed gsd-*.md agent files to
 * match the current effort config, without requiring a full reinstall.
 *
 * Uses install-time resolution (readGsdEffectiveEffortConfig + resolveInstallTimeEffort
 * from bin/install.js) rather than the runtime resolver (resolveEffortInternal), because
 * the sync must mirror what install actually wrote: home defaults merged with project config.
 * The runtime resolver (loadConfig) does not merge ~/.gsd/defaults.json when a project
 * .planning/config.json exists, so it would silently ignore home-level effort changes.
 */
function cmdEffortSync(ctx: ProjectContext, raw: boolean, opts?: { dryRun?: boolean; configDir?: string; runtime?: string }): void {
  requireProjectContext(ctx, 'cmdEffortSync');
  const cwd = ctx.projectRoot;
  opts = opts || {};
  const dryRun = opts.dryRun !== false;

  const config = loadConfig(ctx);
  const runtime = opts.runtime || (config['runtime'] as string) || 'claude';

  // ADR-2313 D7 (#3243) — Codex gets its own `.toml` sync path (strip a stale
  // Anthropic/tier `model` and an orphaned `model_reasoning_effort`, leaving a
  // legal pin untouched). Every other non-claude runtime keeps the prior
  // early-return; the claude branch below is untouched byte-for-byte.
  if (runtime === 'codex') {
    cmdEffortSyncCodex(raw, dryRun, opts.configDir);
    return;
  }

  // #3706: install now bakes OpenCode's resolved effort into agent
  // frontmatter under the `variant:` key (not `effort:`), so OpenCode gets
  // its own sync path — mirroring the codex branch above — rather than
  // falling into the generic "does not use effort: frontmatter" skip.
  if (runtime === 'opencode') {
    cmdEffortSyncOpencode(ctx, raw, dryRun, opts.configDir);
    return;
  }

  if (runtime !== 'claude') {
    output({ synced: 0, skipped: 0, changes: [], dry_run: dryRun, reason: `runtime '${String(maskIfSecret('runtime', runtime))}' does not use effort: frontmatter` }, raw, '');
    return;
  }

  // Use install-time resolvers: they merge ~/.gsd/defaults.json with project config,
  // matching the exact logic used when agents were originally installed. #2071: these
  // live in the shipped sibling install-effort-resolver.cjs (extracted from the
  // package-root bin/install.js, which the installer never copies into a runtime home).
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { readGsdEffectiveEffortConfig, resolveInstallTimeEffort } = require('./install-effort-resolver.cjs') as {
    readGsdEffectiveEffortConfig(cwd: string): Record<string, unknown> | null;
    resolveInstallTimeEffort(cfg: Record<string, unknown> | null, agentName: string): string;
  };
  const effortCfg = readGsdEffectiveEffortConfig(cwd);

  const agentsDir = claudeEffortAgentsDir(opts.configDir);

  if (!fs.existsSync(agentsDir)) {
    output({ synced: 0, skipped: 0, changes: [], dry_run: dryRun, agents_dir: agentsDir, reason: 'agents directory not found' }, raw, '');
    return;
  }
  // An agents folder that is a link out is refused as each other write of `gsd_run` is (#7875).
  if (!dryRun) platformAssertWritable(agentsDir, path.dirname(agentsDir));

  // Skip symlinks — only write regular files to avoid clobbering symlink targets.
  const files = fs.readdirSync(agentsDir).filter(f => {
    if (!f.startsWith('gsd-') || !f.endsWith('.md')) return false;
    try { return fs.lstatSync(path.join(agentsDir, f)).isFile(); } catch { return false; }
  }).sort(); // #3706: sorted like the codex and
  // opencode branches — readdir order is platform-dependent, so leaving it unsorted makes the
  // reported `changes` ordering differ across machines for identical inputs.

  if (files.length === 0) {
    output({ synced: 0, skipped: 0, changes: [], dry_run: dryRun, agents_dir: agentsDir, reason: 'no GSD agent files found' }, raw, '');
    return;
  }

  const changes: EffortSyncChange[] = [];
  let synced = 0;
  let skipped = 0;
  // Local-only counter: reads AND writes are both guarded in this loop (an
  // unreadable or unwritable agent file must not abort the whole sweep), but
  // this result shape (`{synced, skipped, changes, dry_run, agents_dir}`) is
  // long-standing and widely consumed, so it deliberately gains NO new key
  // (no `read_failures`/`write_failures`, unlike the codex/opencode branches
  // below). Instead every per-file failure — read or write — is folded into
  // `skipped` and rides the raw-mode summary token below — `output()`'s
  // third argument is never merged into the emitted JSON object (see io.cts
  // `output()`: it is only read when `raw === true`, entirely replacing the
  // JSON payload), so flipping it to `'failed'` costs nothing in the wire
  // shape while still surfacing the failure to a raw-mode caller. The three
  // branches differ on that reporting shape, but are now also consistent in
  // HOW they publish: every write below goes through the same tmp-file +
  // chmod + retryRenameSync atomic-publish sequence used by
  // cmdEffortSyncCodex and cmdEffortSyncOpencode, so a fault mid-write can
  // never leave an agent file truncated or empty.
  let fileFailureCount = 0;
  const rewrittenFiles: RewrittenFile[] = [];

  for (const file of files) {
    const agentName = file.replace(/\.md$/, '');
    const filePath = path.join(agentsDir, file);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch {
      // An unreadable agent file must not abort the whole sweep. Deliberately
      // NOT adding a new field here: this result shape (`{synced, skipped,
      // changes, dry_run, agents_dir}`) is long-standing and widely consumed,
      // so the failure is folded into `skipped` only, with no
      // read_failures/write_failures list — see `fileFailureCount` above.
      skipped++;
      fileFailureCount++;
      continue;
    }

    // #5683: hash BEFORE any rewrite — only a GSD-owned file gets re-recorded.
    const preHash = tryFileHash(filePath);

    // Resolve using install-time logic: home defaults merged with project config.
    const universalEffort = resolveInstallTimeEffort(effortCfg, agentName);

    // #3533 (10d): 'inherit' means the key must NOT exist. An absent key is
    // the CORRECT state (in sync, skipped) — before #3533 absence read as null
    // drift and the sync re-added a hand-stripped key on every apply. A
    // present key under inherit is stripped, reported as {from, to: null}.
    if (universalEffort === 'inherit') {
      const fmMatchInherit = agentFrontmatterSpan(content, EFFORT_SYNC_FENCE);
      if (!fmMatchInherit) { skipped++; continue; }
      // Presence and value are distinct questions: `effort:` with an EMPTY
      // value is a key that IS present but whose captured value is null (the
      // `(.+?)` group requires at least one char). Deciding "already correct"
      // from a null value alone is wrong here — it would leave an
      // unresolvable `effort: null` key on disk forever. Test presence with
      // its own regex, and only compare values once presence is known.
      const effortPresentInherit = /^effort:/m.test(fmMatchInherit.body);
      if (!effortPresentInherit) { skipped++; continue; }
      const effortMatchInherit = /^effort:[ \t]*(.+?)[ \t]*$/m.exec(fmMatchInherit.body);
      // `effortPresentInherit` is guaranteed true here (checked above), so a
      // failed value match means the key is present with an EMPTY value —
      // report `''`, not `null`, so "present-but-empty" is never conflated
      // with "absent" in the sync output.
      if (!dryRun) {
        // Atomic publish AND mode preservation, same discipline as
        // cmdEffortSyncCodex/cmdEffortSyncOpencode: write to a sibling tmp
        // file, chmod it to match filePath's existing (masked) mode, then
        // retryRenameSync it over the target so filePath is either the old
        // bytes or the new ones, never half-written and never dropped to a
        // default mode. On any failure the tmp file is unlinked (best-effort)
        // and the write is reported (folded into `skipped`/`fileFailureCount`,
        // no new field), not thrown, so the remaining agents still get
        // processed. ONE failure path for this site — no nested try/catch.
        const tmpPathInherit = `${filePath}.tmp.${process.pid}`;
        // Stat filePath BEFORE the write so its mode can be passed at
        // CREATION time — a plain `writeFileSync(tmpPath, data)` creates the
        // tmp file at the default `0666 & ~umask` even when filePath is more
        // restrictive. Best-effort only: a stat failure must not abort the
        // sync, since the content write is what matters, not the mode.
        let originalModeInherit: number | undefined;
        try {
          originalModeInherit = fs.statSync(filePath).mode & 0o7777;
        } catch { /* non-fatal: fall back to writing without an explicit mode */ }
        try {
          platformWriteInPlaceSync(
            tmpPathInherit,
            removeEffortFrontmatter(content),
            originalModeInherit !== undefined ? { mode: originalModeInherit } : undefined,
          );
          // Not redundant with the `mode` option above: `mode` only applies
          // when the file is actually created (O_CREAT). A leftover tmp file
          // from an earlier crashed run would be reused (truncated) at its
          // OLD mode instead, and this chmod is what corrects that case.
          // Best-effort only: a chmod failure must not abort the sync, since
          // the content write is what matters, not the mode.
          try {
            if (originalModeInherit !== undefined) fs.chmodSync(tmpPathInherit, originalModeInherit);
          } catch { /* non-fatal: proceed with default tmp-file mode */ }
          retryRenameSync(tmpPathInherit, filePath);
          rewrittenFiles.push({ path: filePath, preHash });
        } catch {
          try { fs.unlinkSync(tmpPathInherit); } catch { /* already gone or never created */ }
          skipped++;
          fileFailureCount++;
          continue;
        }
      }
      changes.push({ agent: agentName, from: effortMatchInherit ? effortMatchInherit[1] : '', to: null });
      synced++;
      continue;
    }

    // `runtime` is guaranteed 'claude' by the guard above (#3007: only
    // codex's 'ultra' rejection can produce a null value).
    const rendered = renderEffortForRuntime(runtime, universalEffort);
    const newEffortValue = rendered.value as string;

    const fmMatch = agentFrontmatterSpan(content, EFFORT_SYNC_FENCE);
    if (!fmMatch) { skipped++; continue; }

    // Presence and value are distinct questions here too: `currentEffort`
    // reads null both when the key is ABSENT and when it is present with an
    // EMPTY value. `effortPresent` disambiguates those two for the reported
    // `from` below (never `null` when the key is present but empty) — but it
    // has no bearing on the skip check that follows: `newEffortValue` is
    // never null on this path (guarded above), so an absent key already
    // yields `currentEffort === null !== newEffortValue` without consulting
    // presence separately.
    const effortPresent = /^effort:/m.test(fmMatch.body);
    const effortMatch = /^effort:[ \t]*(.+?)[ \t]*$/m.exec(fmMatch.body);
    // `null` (key absent) and `''` (key present, value empty) are distinct
    // states `effortPresent` deliberately disambiguates — collapsing both to
    // `null` here would make the reported `from` lie about which case fired.
    const currentEffort = effortPresent ? (effortMatch ? effortMatch[1] : '') : null;

    if (currentEffort === newEffortValue) { skipped++; continue; }

    if (!dryRun) {
      // Atomic publish AND mode preservation, same discipline as
      // cmdEffortSyncCodex/cmdEffortSyncOpencode: write to a sibling tmp
      // file, chmod it to match filePath's existing (masked) mode, then
      // retryRenameSync it over the target so filePath is either the old
      // bytes or the new ones, never half-written and never dropped to a
      // default mode. On any failure the tmp file is unlinked (best-effort)
      // and the write is reported (folded into `skipped`/`fileFailureCount`,
      // no new field), not thrown, so the remaining agents still get
      // processed. ONE failure path for this site — no nested try/catch.
      const tmpPathSet = `${filePath}.tmp.${process.pid}`;
      // Stat filePath BEFORE the write so its mode can be passed at CREATION
      // time — a plain `writeFileSync(tmpPath, data)` creates the tmp file
      // at the default `0666 & ~umask` even when filePath is more
      // restrictive. Best-effort only: a stat failure must not abort the
      // sync, since the content write is what matters, not the mode.
      let originalModeSet: number | undefined;
      try {
        originalModeSet = fs.statSync(filePath).mode & 0o7777;
      } catch { /* non-fatal: fall back to writing without an explicit mode */ }
      try {
        platformWriteInPlaceSync(
          tmpPathSet,
          setEffortFrontmatter(content, newEffortValue),
          originalModeSet !== undefined ? { mode: originalModeSet } : undefined,
        );
        // Not redundant with the `mode` option above: `mode` only applies
        // when the file is actually created (O_CREAT). A leftover tmp file
        // from an earlier crashed run would be reused (truncated) at its OLD
        // mode instead, and this chmod is what corrects that case.
        // Best-effort only: a chmod failure must not abort the sync, since
        // the content write is what matters, not the mode.
        try {
          if (originalModeSet !== undefined) fs.chmodSync(tmpPathSet, originalModeSet);
        } catch { /* non-fatal: proceed with default tmp-file mode */ }
        retryRenameSync(tmpPathSet, filePath);
        rewrittenFiles.push({ path: filePath, preHash });
      } catch {
        try { fs.unlinkSync(tmpPathSet); } catch { /* already gone or never created */ }
        skipped++;
        fileFailureCount++;
        continue;
      }
    }

    changes.push({ agent: agentName, from: currentEffort, to: newEffortValue });
    synced++;
  }

  // #5683: keep the install manifest in step with the agents just rewritten.
  if (!dryRun) recordManifestFileHashes(path.dirname(agentsDir), rewrittenFiles);

  output(
    { synced, skipped, changes, dry_run: dryRun, agents_dir: agentsDir },
    raw,
    fileFailureCount > 0 ? 'failed' : synced > 0 ? 'changed' : 'ok',
  );
}

/** One `{agent, field, from}` strip reported by {@link cmdEffortSyncCodex} — `to` is always omission (`null`). */
interface CodexEffortSyncChange {
  agent: string;
  field: 'model' | 'model_reasoning_effort';
  from: string;
  to: null;
}

/** A file `parseCodexAgentToml` refused, reported rather than partially rewritten (ADR-2313 D7 row 11). */
interface CodexEffortSyncRefusal {
  agent: string;
  file: string;
  reason: string;
}

/** A read or write that failed mid-sync (fs fault), reported so the remaining agents still get processed. */
interface EffortSyncFileFailure {
  agent: string;
  file: string;
  error: string;
}

/**
 * ADR-2313 D7 (#3243) — the Codex branch of `cmdEffortSync`. Strips a stale
 * Anthropic-flavored/tier `model` pin and an orphaned `model_reasoning_effort`
 * from every installed `~/.codex/agents/<agent>.toml`, leaving a legal
 * real-Codex pin (and its coupled effort) untouched. Dry-run by default; every
 * strip reported as a structured `{agent, field, from}` change; an unparseable
 * document is refused and reported, never partially rewritten (40-design.md
 * "Reconciliation" — parseCodexAgentToml is the STRICT half of the reader/
 * writer split). Result shape is additive over the claude branch's
 * `{synced, skipped, changes, dry_run, agents_dir}` — `refused`,
 * `write_failures`, and `read_failures` are new fields, never a reshape of
 * the existing ones.
 */
function cmdEffortSyncCodex(raw: boolean, dryRun: boolean, configDir?: string): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { getGlobalConfigDir } = require('./runtime-homes.cjs') as { getGlobalConfigDir(runtime: string, explicitDir?: string | null): string };
  const agentsDir = path.join(configDir || getGlobalConfigDir('codex'), 'agents');

  if (!fs.existsSync(agentsDir)) {
    output({ synced: 0, skipped: 0, changes: [], dry_run: dryRun, agents_dir: agentsDir, reason: 'agents directory not found' }, raw, '');
    return;
  }
  if (!dryRun) platformAssertWritable(agentsDir, path.dirname(agentsDir));

  // Skip symlinks — matches the claude branch's existing guard above (only
  // write regular files, never follow a symlink into clobbering its target).
  const files = fs
    .readdirSync(agentsDir)
    .filter(f => {
      if (!f.endsWith('.toml')) return false;
      try { return fs.lstatSync(path.join(agentsDir, f)).isFile(); } catch { return false; }
    })
    .sort();

  const changes: CodexEffortSyncChange[] = [];
  const refused: CodexEffortSyncRefusal[] = [];
  const writeFailures: EffortSyncFileFailure[] = [];
  const readFailures: EffortSyncFileFailure[] = [];
  const rewrittenFiles: RewrittenFile[] = [];
  let synced = 0;
  let skipped = 0;

  for (const file of files) {
    const agentName = file.replace(/\.toml$/, '');
    const filePath = path.join(agentsDir, file);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      // An unreadable agent file must not abort the whole sweep — mirrors the
      // opencode branch's own read guard, reported under its own
      // `read_failures` key so a caller can tell "never read" apart from
      // "read but write failed".
      skipped++;
      readFailures.push({ agent: agentName, file: filePath, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const preHash = tryFileHash(filePath); // #5683
    const parsed = parseCodexAgentToml(content);
    if (!parsed.ok) {
      // Never partially rewritten (40-design.md, ADR-2313 reader/writer
      // boundary): an unparseable document is skipped and reported, not
      // guessed at.
      skipped++;
      refused.push({ agent: agentName, file: filePath, reason: parsed.reason });
      continue;
    }

    let doc = parsed.doc;
    const stripModelNeeded = doc.model !== null && isAnthropicFlavoredModel(doc.model);
    // #838 coupling: an orphaned effort (no model) is always stale; a stale
    // model's effort is coupled to it and strips with it. A legal pin's effort
    // (model present, not Anthropic-flavored) is left untouched (rows 4-5).
    const stripEffortNeeded = doc.reasoningEffort !== null && (stripModelNeeded || doc.model === null);

    if (!stripModelNeeded && !stripEffortNeeded) {
      // Posture-clean, OR a legal pin (and its coupled effort) — reported
      // skipped, never synced (ADR-2313 reader/writer boundary).
      skipped++;
      continue;
    }

    const pendingChanges: CodexEffortSyncChange[] = [];
    if (stripModelNeeded) {
      pendingChanges.push({ agent: agentName, field: 'model', from: doc.model as string, to: null });
      doc = stripModel(doc);
    }
    if (stripEffortNeeded) {
      pendingChanges.push({ agent: agentName, field: 'model_reasoning_effort', from: doc.reasoningEffort as string, to: null });
      doc = stripReasoningEffort(doc);
    }

    if (!dryRun) {
      // Atomic publish (ADR-2313 "never partially rewritten"): write the
      // rendered TOML to a sibling tmp file, then rename it over the target.
      // Same-filesystem rename is atomic, so filePath is either the old bytes
      // or the new ones, never truncated/half-written mid-crash. Deliberately
      // NOT platformWriteSync — its normalizeContent step rewrites CRLF/
      // trailing-newline bytes, which would break the byte-identical
      // round-trip (A14) this writer must preserve. retryRenameSync (not a
      // bare fs.renameSync) carries the transient-Windows-lock retry per
      // DEFECT.WINDOWS-FS-OPS.
      const tmpPath = `${filePath}.tmp.${process.pid}`;
      // Stat filePath BEFORE the write so the original mode is available to
      // pass at creation time, not just at chmod time afterward — otherwise
      // the tmp file is briefly created at the default `0666 & ~umask`
      // (world-readable under a typical 022 umask) even when filePath is
      // e.g. 0600, exposing its contents for the window between creation and
      // chmod. Best-effort: a stat failure must not abort the sync, since the
      // content write is what matters, not the mode.
      let originalMode: number | undefined;
      try {
        originalMode = fs.statSync(filePath).mode & 0o7777;
      } catch { /* non-fatal: fall back to writing without an explicit mode */ }
      try {
        platformWriteInPlaceSync(tmpPath, renderCodexAgentToml(doc), originalMode !== undefined ? { mode: originalMode } : undefined);
        // Not redundant with the `mode` option above: `mode` only applies
        // when the file is actually created (O_CREAT). A leftover tmp file
        // from an earlier crashed run would be reused (truncated) at its OLD
        // mode instead, and this chmod is what corrects that case. Mask off
        // the file-type bits fs.statSync().mode carries (POSIX leaves
        // chmod's handling of those unspecified); best-effort only, since
        // the content write is what matters, not the mode.
        try {
          if (originalMode !== undefined) fs.chmodSync(tmpPath, originalMode);
        } catch { /* non-fatal: proceed with default tmp-file mode */ }
        retryRenameSync(tmpPath, filePath);
        rewrittenFiles.push({ path: filePath, preHash });
      } catch (err) {
        // Reported, not thrown — the remaining agents still get processed.
        // Clean up the orphaned tmp file; filePath itself was never touched.
        try { fs.unlinkSync(tmpPath); } catch { /* already gone or never created */ }
        skipped++;
        writeFailures.push({ agent: agentName, file: filePath, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }

    changes.push(...pendingChanges);
    synced++;
  }

  if (!dryRun) recordManifestFileHashes(path.dirname(agentsDir), rewrittenFiles);

  output(
    { synced, skipped, changes, dry_run: dryRun, agents_dir: agentsDir, refused, write_failures: writeFailures, read_failures: readFailures },
    raw,
    writeFailures.length > 0 || readFailures.length > 0 ? 'failed' : synced > 0 ? 'changed' : 'ok',
  );
}

/**
 * #3706 — the OpenCode branch of `cmdEffortSync`. Maintains the `variant:`
 * frontmatter key install now bakes into every `~/.config/opencode/agents/
 * gsd-*.md` (or configDir-relative equivalent), mirroring exactly what
 * install writes: a resolved universal effort clamped through
 * `clampEffortForHost('opencode', ...)`. Null means the key must be ABSENT —
 * #3533 (10d): an absent key is the correct state under `inherit`, and a
 * level OpenCode does not accept must never be written, so both collapse to
 * the same `target: null` and the same removal path. Result shape is
 * additive over the claude branch, matching the CODEX branch's
 * `{synced, skipped, changes, dry_run, agents_dir, write_failures}`.
 */
function cmdEffortSyncOpencode(ctx: ProjectContext, raw: boolean, dryRun: boolean, configDir?: string): void {
  const cwd = ctx.projectRoot;
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { getGlobalConfigDir } = require('./runtime-homes.cjs') as { getGlobalConfigDir(runtime: string, explicitDir?: string | null): string };
  const agentsDir = path.join(configDir || getGlobalConfigDir('opencode'), 'agents');

  if (!fs.existsSync(agentsDir)) {
    output({ synced: 0, skipped: 0, changes: [], dry_run: dryRun, agents_dir: agentsDir, reason: 'agents directory not found' }, raw, '');
    return;
  }
  if (!dryRun) platformAssertWritable(agentsDir, path.dirname(agentsDir));

  // Skip symlinks — matches the claude branch's existing guard (only write
  // regular files, never follow a symlink into clobbering its target).
  const files = fs
    .readdirSync(agentsDir)
    .filter(f => {
      if (!f.startsWith('gsd-') || !f.endsWith('.md')) return false;
      try { return fs.lstatSync(path.join(agentsDir, f)).isFile(); } catch { return false; }
    })
    .sort();

  // Use install-time resolvers: they merge ~/.gsd/defaults.json with project
  // config, matching the exact logic used when agents were originally
  // installed. Resolved once, outside the loop, like the claude branch.
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { readGsdEffectiveEffortConfig, resolveInstallTimeEffort } = require('./install-effort-resolver.cjs') as {
    readGsdEffectiveEffortConfig(cwd: string): Record<string, unknown> | null;
    resolveInstallTimeEffort(cfg: Record<string, unknown> | null, agentName: string): string;
  };
  const effortCfg = readGsdEffectiveEffortConfig(cwd);

  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
  const { clampEffortForHost } = require('./model-catalog.cjs') as { clampEffortForHost(host: string, effort: string): string | null };

  const changes: EffortSyncChange[] = [];
  const writeFailures: EffortSyncFileFailure[] = [];
  const readFailures: EffortSyncFileFailure[] = [];
  const rewrittenFiles: RewrittenFile[] = [];
  let synced = 0;
  let skipped = 0;

  for (const file of files) {
    const agentName = file.replace(/\.md$/, '');
    const filePath = path.join(agentsDir, file);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      // An unreadable agent file must not abort the whole sweep — degrade
      // like the write path below does, and report it under its own
      // `read_failures` key so a caller can tell "never read" apart from
      // "read but write failed".
      skipped++;
      readFailures.push({ agent: agentName, file: filePath, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const preHash = tryFileHash(filePath); // #5683

    // `target === null` covers both "no effort configured" (inherit) and "a
    // level OpenCode does not accept" — both must produce NO `variant:` key,
    // exactly what install writes.
    const universal = effortCfg ? resolveInstallTimeEffort(effortCfg, agentName) : null;
    const target = universal ? clampEffortForHost('opencode', universal) : null;

    const fmMatch = agentFrontmatterSpan(content, EFFORT_SYNC_FENCE);
    if (!fmMatch) { skipped++; continue; }

    // Presence and value are distinct questions: `variant:` with an EMPTY
    // value is a key that IS present but whose captured value is null (the
    // `(.+?)` group requires at least one char). Deciding "already correct"
    // from a null-vs-null comparison alone is wrong when target is also
    // null — it would leave an unresolvable `variant: null` key on disk
    // forever. Test presence with its own regex, and only compare values
    // once presence is known.
    // Native OpenCode 2.x form (ADR-5331 D5): the effort rides on the model reference as
    // `provider/model#variant`, with no separate `variant:` key. When the agent's `model:` carries a
    // `#` suffix that suffix IS the effort, so the sync edits the model instead of adding a second,
    // conflicting `variant:` line.
    const modelLineMatch = /^model:[ \t]*(.+?)[ \t]*$/m.exec(fmMatch.body);
    const modelValue = modelLineMatch ? modelLineMatch[1].replace(/\r$/, '').replace(/^(["'])(.*)\1$/, '$2') : null;
    const hashAt = modelValue === null ? -1 : modelValue.lastIndexOf('#');
    let modelFormContent: string | null = null;
    let modelFormFrom: string | null = null;
    if (modelValue !== null && hashAt > 0) {
      const base = modelValue.slice(0, hashAt);
      modelFormFrom = modelValue.slice(hashAt + 1);
      if (target !== null && modelFormFrom === target) { skipped++; continue; }
      modelFormContent = setFrontmatterKeyLine(content, 'model', target === null ? base : `${base}#${target}`);
    }
    const variantPresent = /^variant:/m.test(fmMatch.body);
    const variantMatch = /^variant:[ \t]*(.+?)[ \t]*$/m.exec(fmMatch.body);
    // `null` (key absent) and `''` (key present, value empty) are distinct
    // states this code deliberately tracks via `variantPresent` above — a
    // reported `from` that collapses both to `null` would make "no key" and
    // "empty key" indistinguishable in the sync output, even though only one
    // of them actually has a `variant:` line to remove.
    const currentVariant = variantPresent ? (variantMatch ? variantMatch[1] : '') : null;

    if (modelFormContent === null) {
      if (target === null) {
        if (!variantPresent) { skipped++; continue; }
      } else if (variantPresent && currentVariant === target) {
        skipped++;
        continue;
      }
    }

    changes.push({ agent: agentName, from: modelFormContent === null ? currentVariant : modelFormFrom, to: target });
    synced++;

    if (!dryRun) {
      // Atomic publish AND mode preservation, same discipline as
      // cmdEffortSyncCodex above: write to a sibling tmp file, chmod it to
      // match filePath's existing (masked) mode, then retryRenameSync it over
      // the target so filePath is either the old bytes or the new ones, never
      // half-written and never dropped to a default mode. On failure the
      // write is reported, not thrown, so the remaining agents still get
      // processed.
      const tmpPath = `${filePath}.tmp.${process.pid}`;
      // Stat filePath BEFORE the write so its mode can be passed at CREATION
      // time — a plain `writeFileSync(tmpPath, data)` creates the tmp file at
      // the default `0666 & ~umask` (world-readable under a typical 022
      // umask) even when filePath is e.g. 0600, exposing its contents for
      // the window between creation and the chmod below. Mask off the
      // file-type bits (e.g. S_IFREG 0o100000) that fs.statSync().mode
      // carries alongside the permission bits — POSIX leaves chmod's
      // handling of those bits unspecified, and the remote matrix runs Linux
      // only (Darwin tolerating the full mode is not evidence it is safe
      // there). Best-effort only: a stat failure must not abort the sync,
      // since the content write is what matters, not the mode.
      let originalMode: number | undefined;
      try {
        originalMode = fs.statSync(filePath).mode & 0o7777;
      } catch { /* non-fatal: fall back to writing without an explicit mode */ }
      try {
        platformWriteInPlaceSync(
          tmpPath,
          modelFormContent ?? (target === null ? removeFrontmatterKeyLine(content, 'variant') : setFrontmatterKeyLine(content, 'variant', target)),
          originalMode !== undefined ? { mode: originalMode } : undefined,
        );
        // Not redundant with the `mode` option above: `mode` only applies
        // when the file is actually created (O_CREAT). A leftover tmp file
        // from an earlier crashed run would be reused (truncated) at its OLD
        // mode instead, and this chmod is what corrects that case.
        // Best-effort only: a chmod failure must not abort the sync, since
        // the content write is what matters, not the mode.
        try {
          if (originalMode !== undefined) fs.chmodSync(tmpPath, originalMode);
        } catch { /* non-fatal: proceed with default tmp-file mode */ }
        retryRenameSync(tmpPath, filePath);
        rewrittenFiles.push({ path: filePath, preHash });
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch { /* already gone or never created */ }
        changes.pop();
        synced--;
        skipped++;
        writeFailures.push({ agent: agentName, file: filePath, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }
  }

  // Any failure — a write OR a read — must not report 'ok' or 'changed':
  // either would hide that at least one agent's on-disk state is now unknown
  // (unread) or unchanged despite being reported as a pending change (write
  // failed after being pushed onto `changes`/`synced`). `write_failures` and
  // `read_failures` take priority over the synced-count-derived summary below,
  // even when other agents in the same run succeeded.
  //
  // Known limitation, deliberately not fixed here: `output()` only honors its
  // third argument when `raw === true`, and this command's process always
  // exits 0 regardless of the summary string — so `if gsd-tools effort sync;
  // then` reads success in a shell even on a run where every write failed.
  // Making the exit code reflect failure would be a CLI-contract change
  // affecting all three cmdEffortSync* branches (claude, codex, opencode) and
  // is out of scope for this fix.
  if (!dryRun) recordManifestFileHashes(path.dirname(agentsDir), rewrittenFiles);

  output(
    { synced, skipped, changes, dry_run: dryRun, agents_dir: agentsDir, write_failures: writeFailures, read_failures: readFailures },
    raw,
    writeFailures.length > 0 || readFailures.length > 0 ? 'failed' : synced > 0 ? 'changed' : 'ok',
  );
}

/**
 * Detect the phase number for a commit from a declared path list (the caller chooses which lists).
 *
 * #2539: the extraction is anchored to the directory segment immediately under
 * `.planning/phases/` or `.planning/milestones/<version>-phases/`, then run
 * through the project-code-aware `extractPhaseToken` helper. The prior
 * unanchored `match(/(\d+(?:\.\d+)*)-/)` returned the leftmost digit-run-then-
 * hyphen anywhere in the joined path, so a project_code ending in a digit
 * (e.g. PROJECT_V2) made `…/PROJECT_V2-07-name/…` match the `2-` inside `V2-`
 * before the real `07-` phase token — resolving phase "2" instead of "7".
 *
 * Returns the phase number string (e.g. '07', '45.14'), or null when no phase
 * directory segment is present in any of the file paths (e.g. a commit of
 * `.planning/ROADMAP.md` has no phase segment, so no branch is resolved —
 * matching the prior regex-no-match behaviour).
 */
function detectPhaseNumberFromFiles(files: string[] | undefined): string | null {
  if (!files || files.length === 0) return null;
  // A phase directory lives one segment below a `phases` parent segment:
  //   .planning/phases/<phase-dir>/…
  //   .planning/milestones/v1.0-phases/<phase-dir>/…
  // The segment immediately after the `…phases` segment is the phase directory
  // name. extractPhaseToken owns the project-code-aware token read.
  for (const file of files) {
    const norm = String(file).replace(/\\/g, '/').replace(/^\.\//, '');
    // #6912: git reads `phases//01-x`, `phases/./01-x` and `phases/../phases/01-x` as `phases/01-x`, so the
    // path is collapsed here, once; the loop bound below still leaves a trailing `phases/` with no phase
    // directory to resolve.
    const segments = path.posix.normalize(norm).split('/').filter(Boolean);
    for (let i = 0; i < segments.length - 1; i++) {
      if (segments[i] === 'phases' || segments[i].endsWith('-phases')) {
        const phaseDir = segments[i + 1];
        const token = extractPhaseToken(phaseDir);
        // normalizePhaseName is the canonical arbiter of "is this a real phase
        // token": it strips the project-code prefix and returns a zero-padded
        // numeric form for a genuine phase token, or the input unchanged
        // otherwise. Accept the token whenever it normalizes to a numeric
        // phase form (the single-owner rule shared by every other phase-token
        // reader — see #2528).
        //
        // #4126 fix: this used to also require `token !== phaseDir`, on the
        // assumption that extractPhaseToken returning its input unchanged
        // always means "no numeric token found" (its no-match fallback).
        // That assumption is false for a BARE phase directory with no slug
        // remainder (e.g. `.planning/phases/01/`): extractPhaseToken correctly
        // reads "01" as the token, which is simply identical to the directory
        // name in that case — not a fallback. The stale equality check
        // rejected every such directory, leaving `phaseNum` null and silently
        // skipping the whole phase-branch block below (undetected because
        // `phaseTokenShape.test(normalized)` already excludes genuine
        // non-phase fallbacks — e.g. `docs`, `CK-docs` — on its own, since
        // extractPhaseToken's real no-match fallback only fires for dirNames
        // that do not start with a digit or short letter+digit prefix, which
        // normalizePhaseName's leading-`\d+` requirement rejects regardless).
        // Built from the single-owner PHASE_NUMBER_TOKEN_SOURCE (the canonical
        // phase-number grammar — #2128 anti-divergence guard) so this read-side
        // acceptance check cannot drift from every other phase-token reader.
        const normalized = normalizePhaseName(token);
        const phaseTokenShape = new RegExp(`^${PHASE_NUMBER_TOKEN_SOURCE}$`, 'i');
        if (phaseTokenShape.test(normalized)) {
          return token;
        }
      }
    }
  }
  return null;
}

type CommitDocsSource = 'phase' | 'config' | 'gitignore' | 'default';
interface CommitDocsResolution {
  resolved: boolean;
  source: CommitDocsSource;
}

/**
 * #3587: resolve the `phase_commit_docs.<phase-id>` override for `phaseNum`
 * against `config['phase_commit_docs']` (a `{ "<phase-id>": boolean }` map, the
 * same shape `agent_skills`/`features` use for their dynamic key families).
 * Returns `undefined` — "no override applies" — when: no phase is known (B7),
 * the map carries no entry for THIS phase (B5: no cross-phase leak), or the
 * entry exists but is not a boolean (B6: never silently coerced). Both sides of
 * the comparison route through `normalizePhaseName` so `3`, `03`, and `PROJ-03`
 * all resolve to the same entry (B4/B9), reusing the single-owner phase-id
 * normalizer rather than a second, looser string-equality rule.
 */
function resolvePhaseCommitDocsOverride(config: Record<string, unknown>, phaseNum: string | null): boolean | undefined {
  if (!phaseNum) return undefined;
  const overrides = config['phase_commit_docs'];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return undefined;
  const target = normalizePhaseName(phaseNum);
  for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (normalizePhaseName(key) === target) {
      return typeof value === 'boolean' ? value : undefined;
    }
  }
  return undefined;
}

/**
 * #3587: the four-tier `commit_docs` precedence chain for a single commit —
 * `phase_commit_docs.<phase-id>` (tier 1, resolved HERE because this call site
 * is the one place that knows the phase — see 40-design.md "Rejected" §1: NOT
 * inside `loadConfig`, which has no phase context and is called by nearly every
 * command), then the pre-existing explicit `commit_docs` (tier 2), `.gitignore`
 * auto-detect (tier 3), and manifest default (tier 4). Tiers 2-4 are byte-for-
 * behaviour identical to the pre-#3587 inline checks (epic #2292 AC4): when no
 * phase override applies, `resolved` matches exactly what those checks computed
 * and `source` merely labels which of the three decided it.
 *
 * `isPlanningGitIgnored` is a thunk, not a plain boolean, so the pre-existing
 * short-circuit is preserved byte-for-behaviour: the original inline checks
 * only ever ran `isGitIgnored` (a real `git check-ignore` subprocess) when
 * `commit_docs` was truthy, and a phase override or an explicit `commit_docs:
 * false` must keep skipping that call entirely, not just its result. Passing
 * a thunk also keeps this function pure and directly property-testable
 * (test matrix F1) without spawning git.
 */
function resolveCommitDocsPolicy(
  config: Record<string, unknown>,
  phaseNum: string | null,
  isPlanningGitIgnored: () => boolean,
): CommitDocsResolution {
  const phaseOverride = resolvePhaseCommitDocsOverride(config, phaseNum);
  if (phaseOverride !== undefined) return { resolved: phaseOverride, source: 'phase' };
  if (!config['commit_docs']) return { resolved: false, source: 'config' };
  if (isPlanningGitIgnored()) return { resolved: false, source: 'gitignore' };
  return { resolved: true, source: 'default' };
}

// Reason string per commit_docs-resolution source, for the tier-1/tier-2 skip
// envelope below. `phase` gets its OWN reason (`skipped_commit_docs_phase_false`)
// rather than reusing `skipped_commit_docs_false` — telling a user "commit_docs
// is false" when their project setting is actually `true` would be actively
// misleading (design "Rejected" §3). `config` keeps the pre-existing string
// unchanged: `agents/gsd-executor.md` pattern-matches on it (D2).
const COMMIT_DOCS_SKIP_REASON: Record<Exclude<CommitDocsSource, 'default'>, string> = {
  phase: 'skipped_commit_docs_phase_false',
  config: 'skipped_commit_docs_false',
  gitignore: 'skipped_gitignored',
};

type DeclaredRemoval = { path: string; mode: string; sha: string };
type StagingFailure = { file: string; error: string; timed_out: boolean };

// #4208 review: the declared-removal staging lifted out of cmdCommit, which was
// already a critical-risk hotspot before this flag existed. Pure motion -- the
// classification, canonicalisation and entry recording below are unchanged; only
// the two accumulators are local names that the caller merges. `removedPathspec`
// is what joins the commit's pathspec; `removedEntries` is what the caller's
// rollback and its no-change exits restore from.
function stageDeclaredRemovals(cwd: string, removedDeclared: string[]): {
  removedEntries: DeclaredRemoval[];
  removedPathspec: string[];
  failures: StagingFailure[];
} {
  const failures: StagingFailure[] = [];
  const removedPathspec: string[] = [];
  // #4208: caller-declared removals. The #2014 guard above skips a missing
  // `--files` entry because the filesystem cannot tell "moved away" from "not
  // written yet" — only the caller can. `--files-removed` is where the caller
  // says it: every tracked path it names that is absent from disk is staged as
  // a deletion and joins the commit pathspec, so a move is recorded at file
  // granularity without a directory entry that also sweeps in whatever else
  // happens to sit in that directory (a concurrent session's uncommitted todo,
  // in the motivating execute-phase sweep). `--files` keeps its skip-if-missing
  // contract untouched: the two lists are disjoint by construction and only the
  // caller populates the second.
  //
  // An entry may name a file or a directory. `git ls-files` resolves both the
  // same way — a file matches itself, a directory its tracked descendants —
  // and the subsequent absent-from-disk filter is what makes the directory
  // form precise: a tracked file that is still present is NOT a removal and is
  // never touched, and an untracked file under the directory is invisible to
  // `ls-files` in the first place. So `--files-removed .planning/phases/`
  // after an archival `mv` stages exactly the moved-away tracked files.
  //
  // A FILE entry that is still present on disk contradicts the declaration
  // and fails closed as a staging failure rather than being reinterpreted:
  // staging a deletion of a present file would commit a removal git then
  // reports as untracked — #2014's failure from the other side. A path that
  // was never tracked is a no-op (a todo created and moved within the same
  // phase has nothing to remove) rather than an error.
  //
  // `-z` keeps `core.quotePath` from octal-escaping non-ASCII names — the
  // same trap the assume-unchanged probe below documents for `ls-files -v`.
  //
  // Presence is `lstat`, never `stat` / `existsSync`: both of those FOLLOW a
  // symlink, so a tracked link whose target is gone reads as absent, gets its
  // index entry removed, and the worktree still holds the link — the commit
  // then finds no difference against HEAD, reports `nothing_to_commit`, and
  // leaves the deletion staged (driven at review). To git a symlink is a
  // tracked path in its own right; presence means the link, not its target.
  //
  // "Tracked" is the index UNION HEAD. The index alone misses a deletion the
  // caller already staged (`git rm` before this call): the entry is gone from
  // the index, so `ls-files` never lists it, it never reaches the pathspec,
  // and a removal-only call reports `nothing_to_commit` with the deletion
  // still staged (driven at review). HEAD still has it, and `rm --cached
  // --ignore-unmatch` on an already-removed entry is a no-op, so the union
  // costs nothing on the ordinary path. On an unborn HEAD the union is
  // index-only, and an absent index-only path is unstaged but never joins the
  // pathspec: a root commit has no parent to delete it from, and naming it
  // makes `git commit` refuse with "pathspec did not match" (driven).
  //
  // Only ENOENT / ENOTDIR establish absence. Any other `lstat` error (EPERM,
  // EIO) is not "the caller removed this" and fails closed as a staging
  // failure rather than staging a deletion of a path that may well exist.
  //
  // And absence alone does not establish REMOVAL (#4208 review). Some index
  // entries are absent from the worktree BY DESIGN, and `lstat` cannot tell
  // them from a path the caller moved away: a submodule gitlink (mode
  // `160000`) whose directory was deleted by hand — `git ls-files` lists it
  // like any file, and `rm --cached` would detach the submodule with no
  // `.gitmodules` cleanup; a `--skip-worktree` path, which a cone-mode sparse
  // checkout never materialises at all, so a directory entry over a
  // sparse-excluded tree would drop that whole tree from the index; an
  // `--assume-unchanged` path, whose worktree state git itself does not
  // consult; an unmerged entry. So the index listing carries each entry's
  // `ls-files -v` tag, mode and stage alongside the path, and only a plain
  // cached (`H`), stage-0, non-gitlink entry is a removal candidate. Every
  // other state is "not this call's removal to make": under a directory
  // entry it is left alone, exactly like a present file; named directly it
  // contradicts the declaration and fails closed, naming the state. The
  // domain this enumeration covers is what `ls-files -v -s` can emit for an
  // index entry — tags `H`/`S`/`M`/`h` (the `R`/`C`/`K`/`?` letters belong to
  // the `-d`/`-m`/`-k`/`-o` listing modes, never a bare `-s`), modes
  // `100644`/`100755`/`120000` (a symlink is a candidate; presence is the
  // link) /`160000`, and `040000` only under `--sparse`, which is not passed.
  // The same `-v` read the assume-unchanged probe below performs for the
  // ADDITION side, applied here to the removal side.
  type IndexEntry = { tag: string; mode: string; sha: string; stage: string };
  // The empty blob under SHA-1 and SHA-256 object formats — intent-to-add's tell.
  const EMPTY_BLOBS = new Set(['e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813']);
  // A PATH FROM THE INDEX IS NOT A PATHSPEC. `git rm`, `ls-files` and friends
  // parse their operands as pathspecs, so a tracked file literally named
  // `.planning/*.md` GLOBS when handed back to git: driven, `rm --cached` on it
  // also removed `peer.md` and `stays.md`, and only the declared entry was
  // recorded — so the rollback restored one of three and the other two rode out
  // as undisclosed staged deletions. The magic-prefix twin is quieter still: a
  // file named `:(literal)mine` has its prefix PARSED, so the rm matches nothing,
  // exits 0, and the entry silently survives a removal this call then claims.
  // `:(literal)` disables every other magic, including globbing, so the operand
  // means the file it names.
  const lit = literalPathspec;
  const notARemoval = (e: IndexEntry): string | null => {
    if (e.mode === '160000') return 'a submodule gitlink, not a file';
    if (e.tag === 'S') return 'skip-worktree (sparse-checkout): absent by checkout, not removed';
    if (e.tag === 'h') return 'assume-unchanged: git does not consult its worktree state';
    if (e.stage !== '0') return 'an unmerged index entry';
    if (e.tag !== 'H') return `index state '${e.tag}'`;
    return null;
  };
  const lstatState = (p: string): 'present' | 'absent' | NodeJS.ErrnoException => {
    try {
      fs.lstatSync(p);
      return 'present';
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'absent' : err;
    }
  };
  // `rev-parse -q --verify HEAD` exits 1 both for an unborn HEAD and for a
  // spawn timeout (`execGit` collapses one to `exitCode: 1`). Only a probe that
  // actually answered may downgrade the union to index-only; an unanswered one
  // fails closed, because silently dropping the HEAD half re-opens the
  // pre-staged-deletion omission this union exists to close.
  let headExists = false;
  let headProbeFailure: { error: string; timed_out: boolean } | null = null;
  if (removedDeclared.length > 0) {
    const headProbe = execGit(['rev-parse', '-q', '--verify', 'HEAD'], { cwd });
    if (headProbe.exitCode === 0) {
      headExists = true;
    } else if (isSpawnTimeout(headProbe) || headProbe.error !== null) {
      headProbeFailure = { error: headProbe.stderr || headProbe.stdout || 'HEAD probe failed', timed_out: isSpawnTimeout(headProbe) };
    }
  }
  // Every index entry this call removes, recorded BEFORE the `rm --cached`
  // so the rollback below can put it back exactly — mode and blob — with
  // `update-index --cacheinfo`. `git reset -- <path>` cannot do that: it
  // restores from HEAD, which does not exist on an unborn branch (so a root
  // commit's failed call used to leave every earlier removal unstaged, in
  // violation of the only-what-THIS-call-staged invariant above) and which
  // is not what the index held when the caller had pre-staged a modified
  // blob at that path. Recording the entry answers both without putting the
  // path on the commit pathspec, where an unborn HEAD makes `git commit`
  // refuse it (driven; see the union note above).
  const removedEntries: Array<{ path: string; mode: string; sha: string }> = [];
  for (const entry of removedDeclared) {
    if (headProbeFailure !== null) {
      failures.push({ file: entry, ...headProbeFailure });
      continue;
    }
    // `-v -s`: tag, mode, blob, stage and path per record — see notARemoval.
    // `lit` here too: the caller's declared entry is a PATH, not a glob —
    // that is `--files-removed`'s whole contract — and :(literal) still
    // resolves a directory to its descendants (driven), so the directory form
    // is unaffected while a file literally named `*.md` or `:(literal)x` means
    // itself.
    const listed = execGit(['ls-files', '-v', '-s', '-z', '--', lit(entry)], { cwd });
    if (listed.exitCode !== 0) {
      failures.push({
        file: entry,
        error: listed.stderr || listed.stdout,
        timed_out: isSpawnTimeout(listed),
      });
      continue;
    }
    const indexed = new Map<string, IndexEntry>();
    let unparseable: string | null = null;
    for (const rec of listed.stdout.split('\0').filter(Boolean)) {
      const m = /^(\S) (\d{6}) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(rec);
      if (m === null) { unparseable = rec; break; }
      indexed.set(m[5], { tag: m[1], mode: m[2], sha: m[3], stage: m[4] });
    }
    if (unparseable !== null) {
      // A record this code cannot read is not a path it may remove.
      failures.push({ file: entry, error: `unparseable ls-files record: ${unparseable}`, timed_out: false });
      continue;
    }
    const tracked = new Set(indexed.keys());
    // Does the entry name THIS tracked path itself (the caller declared a
    // FILE removed) or a directory above it? Decided on RESOLVED paths, never
    // on the strings: `ls-files` prints cwd-relative paths, and a caller may
    // pass an absolute path, `./x`, a trailing slash, or run under `--cwd`,
    // any of which fails a string compare and would silently take the
    // directory polarity — a directly named gitlink then SKIPS instead of
    // refusing (found by the round's review, driven with an absolute path).
    const entryAbs = path.resolve(cwd, entry);
    const entryRel = path.relative(cwd, entryAbs).split(path.sep).join('/');
    // Canonical form: realpath of the longest EXISTING prefix, with the absent
    // tail re-appended. The declared path is usually absent (that is the
    // point), and `process.cwd()` returns the real path where the caller may
    // hold a symlinked spelling — macOS `/var` → `/private/var` is the live
    // instance (CI, this PR's own test) — so a resolve-only compare still
    // took the directory polarity there.
    const canon = (p: string): string => {
      let cur = path.resolve(cwd, p); const tail: string[] = [];
      for (;;) {
        try { return path.join(fs.realpathSync.native(cur), ...tail); } catch { /* absent: climb */ }
        const parent = path.dirname(cur);
        if (parent === cur) return path.join(cur, ...tail);
        tail.unshift(path.basename(cur)); cur = parent;
      }
    };
    const namesItself = (p: string): boolean => p === entryRel || path.resolve(cwd, p) === entryAbs || canon(p) === canon(entry);
    const inHeadPaths = new Set<string>();
    if (headExists) {
      // `ls-tree` is plumbing and runs no hook of the user, and it does not take the `icase` magic that
      // `GIT_ICASE_PATHSPECS=1` puts on every pathspec, so take the variable away for this one call (#7888, XX7).
      const inHead = execGit(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', lit(entry)], { cwd, env: { GIT_ICASE_PATHSPECS: '0' } });
      if (inHead.exitCode !== 0) {
        failures.push({
          file: entry,
          error: inHead.stderr || inHead.stdout,
          timed_out: isSpawnTimeout(inHead),
        });
        continue;
      }
      for (const p of inHead.stdout.split('\0').filter(Boolean)) { tracked.add(p); inHeadPaths.add(p); }
    }
    if (tracked.size === 0) continue;
    const entryState = lstatState(path.resolve(cwd, entry));
    if (entryState !== 'present' && entryState !== 'absent') {
      failures.push({ file: entry, error: `lstat ${entryState.code ?? ''}: ${entryState.message}`, timed_out: false });
      continue;
    }
    let entryIsDirectory = false;
    if (entryState === 'present') {
      try { entryIsDirectory = fs.lstatSync(path.resolve(cwd, entry)).isDirectory(); } catch { /* raced away: treat as a present non-directory below */ }
    }
    if (entryState === 'present' && !entryIsDirectory) {
      // A present non-directory entry (a file, or ANY symlink — a link to a
      // directory is still one tracked path) contradicts the declaration.
      failures.push({
        file: entry,
        error: `declared in --files-removed but still present on disk: ${entry}`,
        timed_out: false,
      });
      continue;
    }
    for (const trackedPath of tracked) {
      const indexEntry = indexed.get(trackedPath);
      let reason = indexEntry === undefined ? null : notARemoval(indexEntry);
      // Intent-to-add (`git add -N`) renders as a plain `H 100644 <empty
      // blob> 0` — the flag is not in the listing — yet nothing tracked exists
      // to remove, and a rollback via `--cacheinfo` cannot restore the flag.
      // It is the one state whose blob is the empty blob, whose path is not in
      // HEAD, and which `diff --cached` treats as absent from the index; an
      // ordinary staged empty file shows there as added. Three probes, on the
      // rare empty-blob path only.
      if (reason === null && indexEntry !== undefined && EMPTY_BLOBS.has(indexEntry.sha) && !inHeadPaths.has(trackedPath)) {
        const cached = execGit(['diff', '--cached', '--name-only', '-z', '--', lit(trackedPath)], { cwd });
        if (cached.exitCode === 0 && cached.stdout.split('\0').filter(Boolean).length === 0) reason = 'an intent-to-add entry (git add -N), not tracked content';
      }
      if (reason !== null) {
        if (namesItself(trackedPath)) {
          failures.push({
            file: entry,
            error: `declared in --files-removed but is ${reason}: ${trackedPath}`,
            timed_out: false,
          });
        }
        continue;
      }
      const state = lstatState(path.resolve(cwd, trackedPath));
      if (state === 'present') continue;
      if (state !== 'absent') {
        failures.push({ file: trackedPath, error: `lstat ${state.code ?? ''}: ${state.message}`, timed_out: false });
        continue;
      }
      // A HEAD-only path (the caller already `git rm`'d it) has no index entry
      // to record or restore; the `rm` below is then a no-op.
      // READ the entry before the mutation, RECORD it only after the mutation
      // SUCCEEDS. The read must precede (the rm is what destroys the mode/blob
      // the restore needs); the record must not, because `removedEntries` is
      // the set this call claims to have staged. Recording ahead of the rm made
      // a FAILED rm — a stale `index.lock` is the driven case — contribute an
      // entry the rollback then reported as "still staged in the index" when
      // nothing had been staged at all: a false disclosure, the mirror of the
      // silent one the disclosure was added to fix.
      const recordable = indexEntry !== undefined
        ? { path: trackedPath, mode: indexEntry.mode, sha: indexEntry.sha }
        : null;
      // `--ignore-unmatch` makes "no such index entry" a success, so a non-zero
      // exit is a real I/O failure — same reading as the default-mode branch.
      const rmResult = execGit(['rm', '--cached', '--ignore-unmatch', '--', lit(trackedPath)], { cwd });
      if (rmResult.exitCode === 0) {
        if (recordable !== null) removedEntries.push(recordable);
        // Re-check AFTER the index mutation. The absence test and the `rm` are
        // not atomic, and the scoped `git commit -- <paths>` below reads the
        // WORKTREE, so a path recreated in between would be committed as its
        // new content under a message that declared it removed. A reappearance
        // is a contradiction like any other: staging failure, and the rollback
        // restores the recorded entry. Narrows the window; does not close it.
        if (lstatState(path.resolve(cwd, trackedPath)) !== 'absent') {
          failures.push({
            file: trackedPath,
            error: `declared in --files-removed but reappeared on disk: ${trackedPath}`,
            timed_out: false,
          });
          continue;
        }
        // Unborn HEAD: nothing to delete FROM, so the path is unstaged only and
        // never joins the pathspec; its rollback is the recorded entry above.
        if (headExists) removedPathspec.push(trackedPath);
      } else {
        // A NON-ZERO rm is NOT proof the index is untouched. `execGit` collapses
        // a spawn timeout to a non-zero exit, and a killed `git rm` can already
        // have written the index — so keying the record on the exit code alone
        // drops a real mutation on the timeout path (driven: a post-index-change
        // hook that outlives the timeout leaves `D <path>` staged and reported
        // nowhere). The exit code answers "did the command succeed", never "did
        // the index change". ASK THE INDEX instead — three honest arms, and no
        // arm asserts a state it did not observe.
        // THE ORIGINAL FAILURE IS PUSHED FIRST. `failures[0]` sets the result's
        // `reason`, `file`, `error` and timeout classification, so appending the
        // probe's diagnostic ahead of it renamed the cause: a timed-out rm was
        // reported as a permission error and lost its `timed_out: true`.
        failures.push({
          file: trackedPath,
          error: rmResult.stderr || rmResult.stdout,
          timed_out: isSpawnTimeout(rmResult),
        });
        if (recordable !== null) {
          const after = execGit(['ls-files', '-s', '-z', '--', lit(trackedPath)], { cwd });
          if (after.exitCode !== 0) {
            // Could not determine. Say so; never silently assume either way.
            failures.push({
              file: trackedPath,
              error: `removal failed and the index state for this path could NOT be determined: ${after.stderr || after.stdout}`,
              timed_out: isSpawnTimeout(after),
            });
          } else if (after.stdout.replace(/\0/g, '').trim() === '') {
            // The entry is gone: the rm mutated the index before it failed, so
            // this call owns the removal and must restore/disclose it.
            removedEntries.push(recordable);
          }
          // else: the entry is still there — nothing was staged, nothing to undo.
        }
      }
    }
  }
  return { removedEntries, removedPathspec, failures };
}

// The one owner of which paths a commit declares: --files plus --files-removed.
function declaredPaths(files: string[] | undefined, filesRemoved: string[] | undefined): string[] {
  return [...(files ?? []), ...(filesRemoved ?? [])];
}

/**
 * #6043 (ADR-4908 §3): a committing verb commits in the checkout the process
 * runs in. Returns the typed refusal when it cannot: not a git repository, or
 * `cwd` / a path to commit resolves outside `ctx.worktreeRoot`.
 * `cwd` and the worktree root are compared by realpath; a relative path is
 * resolved lexically against the canonical `cwd`, so a `.planning` symlink
 * inside the worktree stays inside; an absolute path is canonicalized through
 * its nearest existing ancestor directory.
 * A degraded context (git timed out or could not run) makes no claim about the
 * worktree, so it never refuses.
 */
function commitRefusal(
  ctx: ProjectContext,
  files: string[] | undefined,
  filesRemoved: string[] | undefined,
): { reason: 'not_git_repo' | 'outside_worktree'; message: string; skipped?: false } | null {
  requireProjectContext(ctx, 'commitRefusal');
  const cwd = ctx.projectRoot;
  if (ctx.provenance.reason === 'not_git_repo') {
    return { reason: 'not_git_repo', message: `commit refused: ${cwd} is not inside a git repository` };
  }
  if (ctx.provenance.degraded) return null;
  const realOrSelf = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const norm = (p: string): string => {
    const slashed = p.replace(/\\/g, '/');
    return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
  };
  const inside = (target: string, root: string): boolean => isContainedIn(norm(target), norm(root), { sep: '/' });
  const worktreeRoot = realOrSelf(path.resolve(ctx.worktreeRoot));
  const realCwd = realOrSelf(path.resolve(cwd));
  const declared = declaredPaths(files, filesRemoved);
  const targets = declared.length > 0 ? declared : ['.planning/'];
  // Lexical against the canonical cwd: a `.planning` symlink component is not followed.
  const resolveTarget = (t: string): string =>
    path.isAbsolute(t) ? resolveThroughAncestor(path.resolve(t), fs.realpathSync.native) : path.resolve(realCwd, t);
  const escaping = !inside(realCwd, worktreeRoot)
    ? realCwd
    : targets.map(resolveTarget).find((abs) => !inside(abs, worktreeRoot));
  if (escaping === undefined) return null;
  return {
    reason: 'outside_worktree',
    skipped: false,
    message: `commit refused: ${escaping} is outside the worktree ${worktreeRoot}; ` +
      'pass the checkout that owns the path with --project-dir to commit there',
  };
}

/**
 * Declared paths are relative to the project root (where `.planning` lives); git runs in the
 * worktree root. Equal roots (the common layout) leave every path as the caller wrote it; a
 * project nested inside the worktree gets its paths re-based so git sees the same files.
 */
function rebaseToWorktree(ctx: ProjectContext, declared: string[] | undefined): string[] | undefined {
  if (!declared) return declared;
  // Compared as real paths: the resolver keeps the caller's spelling of projectRoot (a symlinked
  // /tmp, a symlinked checkout) while worktreeRoot is canonical, so the strings can differ for
  // one directory. A lexical relative() across the two spellings yields `..`-prefixed paths.
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const projectReal = real(ctx.projectRoot);
  const worktreeReal = real(ctx.worktreeRoot);
  if (projectReal === worktreeReal) return declared;
  return declared.map((p) => (path.isAbsolute(p)
    ? p
    : path.relative(worktreeReal, path.resolve(projectReal, p)).split(path.sep).join('/')));
}

/**
 * The one evaluation of "would a commit of these files proceed under commit_docs": shared by
 * cmdCommit and `uat complete-session`'s pre-check so the two cannot diverge. Config and the
 * gitignore probe read the project root (ADR-4908 section 3).
 */
function commitDocsPolicyFor(ctx: ProjectContext, config: Record<string, unknown>, files: string[] | undefined): ReturnType<typeof resolveCommitDocsPolicy> {
  return resolveCommitDocsPolicy(
    config,
    detectPhaseNumberFromFiles(files),
    () => isGitIgnored(ctx, '.planning'),
  );
}

/**
 * Refuse a `commit` that holds a file of a silent listed repository (`heldSilentFolder`). git gets the declared files
 * that exist and the declared removals, or `.planning/` without them; without `--files`, on `--amend` and during a
 * merge it takes the whole index too. No git runs here where no listed repository is silent. Otherwise returns the
 * exclude entries that each `git add` of this call gets (`silentEntryExclusions`).
 */
function refuseSilentFiles(
  ctx: ProjectContext,
  repos: ReturnType<typeof silentListedRepositories>,
  files: string[] | undefined,
  filesRemoved: string[] | undefined,
  amend: boolean,
): string[] {
  const silent = repos.map((repo) => ({
    realPath: repo.realPath,
    message: `${silentText([repo], (dir) => ioMod.formatDiagnosticToken(dir))}, and this commit holds files of it, so nothing is committed`,
  }));
  if (silent.length === 0) return [];
  const cwd = ctx.worktreeRoot;
  const removed = filesRemoved ?? [];
  const explicit = (files && files.length > 0) || removed.length > 0;
  const named = (files ?? []).filter((file) => fs.existsSync(path.resolve(cwd, file)));
  const entries = explicit
    // A removal is a path and a `--files` entry is what `git add` makes of it: see the staging below.
    ? [...named, ...removed.map(literalPathspec)]
    : (rebaseToWorktree(ctx, ['.planning/']) ?? ['.planning/']);
  const own = explicit ? [...named, ...removed] : [];
  const index = !explicit || amend || execGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd }).exitCode === 0;
  const held = heldSilentFolder(ctx, silent, { entries, index, own });
  if (held !== null) error(held.message, ERROR_REASON.USAGE, { committed: false, hash: null });
  return silentEntryExclusions(ctx, silent);
}

function cmdCommit(ctx: ProjectContext, message: string | undefined, files: string[] | undefined, raw: boolean, amend: boolean, noVerify: boolean, filesRemoved?: string[], ofRun = false): void {
  requireProjectContext(ctx, 'cmdCommit');
  // #7888: the records of a run are in the project folder, so a run commits them there from a shell in a configured
  // sub-repo. `--project-dir` wins over this. A repository of the shell that does not answer commits nothing; one that is
  // not of the project is refused by `commitRefusal`, as outside the worktree.
  const silent = ofRun ? silentCheckout(ctx) : null;
  const toProject = ofRun && ctx.provenance.source !== 'explicit' && isSubRepoShell(ctx);
  if (toProject) ctx = resolveProjectContext(ctx.projectRoot, { explicit: ctx.projectRoot });
  // ADR-4908 §3: git and the commit run in worktreeRoot; `.planning` content and config
  // resolve against projectRoot.
  const cwd = ctx.worktreeRoot;
  if (!message && !amend) {
    error('commit message required');
  }

  // Sanitize commit message: strip invisible chars and injection markers
  // that could hijack agent context when commit messages are read back
  let sanitizedMessage = message;
  if (sanitizedMessage) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/unbound-method
    const { sanitizeForPrompt } = require('./security.cjs') as { sanitizeForPrompt(text: unknown): string };
    sanitizedMessage = sanitizeForPrompt(sanitizedMessage);
  }

  // Read before `loadConfig`, which can rewrite `planning.sub_repos` (#7888).
  const silentRepos = silentListedRepositories(ctx);
  // A list that cannot be read stops the git verbs; this one also commits the records of GSD, so it says so and goes on.
  const listProblem = subReposProblem(ctx);
  if (listProblem !== null) {
    // Cut by code points, so that no character is cut in half.
    const points = [...listProblem];
    const shown = points.length > 100 ? `${points.slice(0, 100).join('')}…` : listProblem;
    process.stderr.write(`warning: planning.sub_repos cannot be read (${ioMod.formatDiagnosticToken(shown)}), so no listed sub-repo is checked\n`);
  }
  const config = loadConfig(ctx);

  // Check commit_docs config — #3587: resolved through the tier 1
  // (phase_commit_docs.<phase-id>) → tier 2 (commit_docs) → tier 3 (.gitignore)
  // → tier 4 (default) precedence chain; see resolveCommitDocsPolicy above.
  // `skipped: true` is explicit so agent prompts can match on a first-class
  // success signal rather than inferring "skip" from "committed is missing"
  // and improvising raw git fallbacks (#3678).
  // A removal-only commit (--files-removed) still names its phase dir: resolve the tier from
  // both lists.
  const commitDocsPolicy = commitDocsPolicyFor(ctx, config, declaredPaths(files, filesRemoved));
  if (!commitDocsPolicy.resolved) {
    const result = {
      committed: false,
      skipped: true,
      hash: null,
      reason: COMMIT_DOCS_SKIP_REASON[commitDocsPolicy.source as Exclude<CommitDocsSource, 'default'>],
    };
    output(result, raw, 'skipped');
    return;
  }

  // After the skips that need no git.
  if (silent !== null) error(`${silentText([silent], (dir) => ioMod.formatDiagnosticToken(dir))}, so nothing is committed`, ERROR_REASON.USAGE);

  // With no git in the project folder the records stay uncommitted, which the shell of the user cannot change. A
  // `.git` that git cannot use is not that case: it is refused below, as from the project folder.
  if (toProject && ctx.provenance.reason === 'not_git_repo' && readRootGitEntry(ctx.projectRoot).kind === 'none') {
    output({ committed: false, skipped: true, hash: null, reason: 'skipped_no_git_in_project_folder' }, raw, 'skipped');
    return;
  }

  // #6043: refuse before branching or staging, and only AFTER the commit_docs
  // skip above, so a benign skip is never turned into an error.
  const refusal = commitRefusal(ctx, files, filesRemoved);
  if (refusal) {
    error(refusal.message, refusal.reason === 'not_git_repo' ? ERROR_REASON.COMMIT_NOT_GIT_REPO : ERROR_REASON.COMMIT_OUTSIDE_WORKTREE, {
      committed: false,
      ...(refusal.skipped === false ? { skipped: false } : {}),
      hash: null,
    });
  }
  // Past the refusal, git sees the declared paths relative to the worktree it runs in.
  files = rebaseToWorktree(ctx, files);
  filesRemoved = rebaseToWorktree(ctx, filesRemoved);

  // #7888: no file of a listed sub-repo that does not answer is committed into the repository of the checkout. Before
  // any branch or index change.
  const excluded = refuseSilentFiles(ctx, silentRepos, files, filesRemoved, amend);

  // Ensure branching strategy branch exists before first commit (#1278).
  // Pre-execution workflows (discuss, plan, research) commit artifacts but the branch
  // was previously only created during execute-phase — too late.
  const branchingStrategy = config['branching_strategy'] as string | undefined;
  if (branchingStrategy && branchingStrategy !== 'none') {
    let branchName: string | null = null;
    // #4055: the phase directory (cwd-relative POSIX path from
    // findPhaseInternal) captured while resolving the phase identity — the
    // state-3 guard below needs it for the committed-history check.
    let phaseDirRelative: string | null = null;
    if (branchingStrategy === 'phase') {
      // Determine which phase we're committing for from the file paths.
      // #2539: the extraction is anchored to the directory SEGMENT immediately
      // under `.planning/phases/` (or `.planning/milestones/<v>-phases/`) and
      // runs through the project-code-aware extractPhaseToken helper, NOT a
      // free unanchored regex. The prior `match(/(\d+(?:\.\d+)*)-/)` returned
      // the leftmost digit-run-then-hyphen anywhere in the joined path, so a
      // project_code ending in a digit (PROJECT_V2) made `.../PROJECT_V2-07-…`
      // match the `2-` inside `V2-` before the real `07-` phase token —
      // resolving phase "2" instead of phase "7" and silently checking out the
      // wrong branch. extractPhaseToken already owns project-code-aware phase-
      // token parsing (it is the single owner shared by the other 6 call sites
      // — see #2528 for the parallel drift problem in phase-locator/phase),
      // so this is the canonical path-segment-bound read, not a fourth copy.
      const phaseNum = detectPhaseNumberFromFiles(declaredPaths(files, filesRemoved));
      // #3734: a 999.x/0.x backlog sentinel is a parking-lot entry, not a real
      // phase — the phase arm must never branch-mutate for it (isSentinelPhaseId
      // is the invariant's single owner, src/phase-id.cts).
      if (phaseNum && !isSentinelPhaseId(phaseNum)) {
        const phaseInfo = findPhaseInternal(ctx, phaseNum, undefined, phaseDirectoryOptions(ctx, config)) as Record<string, unknown> | null;
        if (phaseInfo) {
          // #4126: shared with init.cts's cmdInitExecutePhase branch_name field
          // via the one canonical renderer (src/phase-id.cts) so an undeliverable
          // phase_slug degrades identically at both call sites instead of each
          // independently substituting the literal word 'phase'.
          branchName = renderPhaseBranchName(
            config['phase_branch_template'] as string,
            phaseInfo['phase_number'],
            phaseInfo['phase_slug'],
          );
          // #4055: findPhaseInternal already returns the directory as a
          // cwd-relative POSIX path.
          const dir = phaseInfo['directory'];
          if (typeof dir === 'string' && dir !== '') phaseDirRelative = rebaseToWorktree(ctx, [dir])?.[0] ?? dir;
        }
      }
    } else if (branchingStrategy === 'milestone') {
      const milestoneInfo = getMilestoneInfo(ctx);
      // #3216 review Finding 3: explicit scope gate instead of plain truthiness.
      // COMPLETE and TRUNCATED both carry a real `version` (ADR-3180 §7.2 rule
      // 6 — TRUNCATED means the version resolved but the milestone's NAME did
      // not), so a TRUNCATED identity is acceptable here: `milestone.version`
      // only feeds a BRANCH NAME, and `generateSlugInternal(null) || 'milestone'`
      // already degrades the missing name to the literal "milestone" slug on
      // purpose. This differs from `archivePhaseDirectories` (milestone.cts),
      // which uses the same value as a DIRECTORY NAME and therefore demands
      // COMPLETE only — a real-but-unnamed version is not safe enough there.
      const milestone = milestoneInfo.scope === SCOPE.COMPLETE || milestoneInfo.scope === SCOPE.TRUNCATED
        ? milestoneInfo.value
        : null;
      if (milestone && milestone.version) {
        branchName = (config['milestone_branch_template'] as string)
          .replace('{milestone}', milestone.version)
          .replace('{slug}', generateSlugInternal(milestone.name) || 'milestone');
      }
    }
    if (branchName) {
      // #4055: state-3 discriminator for the create arm. `rev-parse --verify`
      // alone cannot distinguish "branch never existed" (create is the #1278
      // intent) from "branch existed, was merged, then deleted" (the phase is
      // over — recreating it hijacks the close-out commit onto a resurrected
      // ref, the #3079 bug #3363 reopened). Both extra conditions come from
      // the confirmed issue: the create arm may fire only for a phase whose
      // directory has NO committed history on the current line (a genuinely
      // new phase) while the caller sits on the resolved base branch.
      const currentBranch = execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
      if (currentBranch.exitCode === 0 && currentBranch.stdout.trim() !== branchName) {
        // #2539/#3079/#3207: two cases the prior (#3079) code collapsed into one.
        // #1278 intent: CREATE the phase/milestone branch before the FIRST commit
        // on it so the phase's work accumulates there. #3079/#2539 hazard: never
        // silently switch an already-checked-out working branch onto a DIFFERENT
        // EXISTING branch — that resurrects merged-and-deleted phase branches and
        // silently moves HEAD onto a stale ref (#2539 AC2: an auto-checkout
        // mid-commit must never happen silently).
        // Reconciliation (#3207): a brand-new branch has no resurrection target,
        // so create-and-switch is safe here and is exactly the #1278 intent; an
        // EXISTING branch is never switched to (the else arm logs + commits in
        // place). The fresh create is logged so the first phase-scoped commit is
        // not silent about where the work is landing (#3207 AC3).
        // #4055: "brand-new" is now VERIFIED, not assumed — see the state-3
        // guard between the verify and the create below.
        const verify = execGit(['rev-parse', '--verify', `refs/heads/${branchName}`], { cwd });
        if (verify.exitCode !== 0) {
          // Branch does not exist — but absence alone cannot distinguish a
          // genuinely new phase from a merged-and-deleted one (#4055).
          let createBlockReason: string | null = null;
          if (branchingStrategy === 'phase' && phaseDirRelative) {
            // #4055 residual: searchPhaseInDir's #2237 fail-safe can return an
            // empty `directory` for ambiguous phase names (leaving
            // phaseDirRelative null) — there the history half is skipped and
            // only the base check below guards; shallow clones can also show
            // an empty probe for old merged phases (depth-sensitive).
            const history = execGit(
              ['log', 'HEAD', '--oneline', '--', phaseDirRelative],
              { cwd },
            );
            if (history.exitCode === 0 && history.stdout.trim() !== '') {
              createBlockReason =
                'its phase directory already has committed history (the phase is resolved)';
            }
          }
          if (!createBlockReason) {
            // The base half of the guard applies to BOTH strategies (it does
            // not need a directory): a phase/milestone branch is created only
            // from the resolved base branch. NOTE the milestone arm keeps its
            // existence-only guard for the HISTORY half — a merged-and-deleted
            // milestone branch remains resurrectable by an on-base caller
            // until a milestone-directory derivation exists here (#4055
            // follow-up candidate).
            /* eslint-disable @typescript-eslint/no-require-imports */
            const gitBaseBranch = require('./git-base-branch.cjs') as {
              resolveBaseBranch: (ctx: ProjectContext) => string;
            };
            /* eslint-enable @typescript-eslint/no-require-imports */
            // git and the base-branch config read run in the worktree root here, as before this took a context.
            const resolvedBase = gitBaseBranch.resolveBaseBranch(resolveProjectContext(cwd, { explicit: cwd }));
            if (resolvedBase && resolvedBase !== currentBranch.stdout.trim()) {
              createBlockReason =
                `the current branch "${currentBranch.stdout.trim()}" is not the ` +
                `resolved base branch "${resolvedBase}"`;
            }
          }
          if (createBlockReason === null) {
            // State 1 confirmed: brand-new phase, first phase-scoped commit
            // from the base branch. CREATE AND SWITCH (the #1278 first-commit
            // case). checkout -b cannot resurrect anything: the branch was
            // just verified absent, so it is created fresh at HEAD.
            const create = execGit(['checkout', '-b', branchName], { cwd });
            if (create.exitCode === 0) {
              process.stderr.write(
                `${branchingStrategy} branch "${branchName}" created; switched to it for this commit.\n`
              );
            } else {
              process.stderr.write(
                `Warning: could not create ${branchingStrategy} branch "${branchName}" ` +
                `(${create.stderr.trim()}); committing on the current branch "${currentBranch.stdout.trim()}".\n`
              );
            }
          } else {
            // State 3 (or a non-base caller): the phase is resolved — commit
            // in place, disclosed (#2539 AC2), never recreate the branch.
            process.stderr.write(
              `Warning: resolved ${branchingStrategy} branch "${branchName}" is absent and ` +
              `will not be recreated (${createBlockReason}); committing on the current ` +
              `branch "${currentBranch.stdout.trim()}" instead of recreating it.\n`
            );
          }
        } else {
          // Branch already exists — do NOT switch, commit on current branch.
          process.stderr.write(
            `Warning: resolved ${branchingStrategy} branch "${branchName}" already exists; ` +
            `committing on the current branch "${currentBranch.stdout.trim()}" instead of switching.\n`
          );
        }
      }
    }
  }

  // Stage files
  // #4208: `--files-removed` is a declared scope in its own right — a caller
  // that names only removals must not fall through to the unscoped
  // `.planning/` sweep, which would commit everything under it.
  const removedDeclared = filesRemoved ?? [];
  const explicitFiles = (files && files.length > 0) || removedDeclared.length > 0;
  // The default scope is a project-relative path too: rebase it like the declared ones.
  const filesToStage = explicitFiles ? (files ?? []) : (rebaseToWorktree(ctx, ['.planning/']) ?? ['.planning/']);
  const stagedPaths: string[] = [];
  // #2608: a `git add` that fails must abort the commit, not be skipped.
  // #2523 stopped a failed path entering the commit pathspec, but skipping it
  // silently left two bad outcomes: a PARTIAL commit when only some requested
  // paths failed, and a misleading `nothing_to_commit` when all of them did —
  // in both cases the original staging error (permissions, unwritable index in
  // a linked worktree, timeout) was discarded and the operator saw a downstream
  // pathspec error pointing at an innocent file.
  const stagingFailures: Array<{ file: string; error: string; timed_out: boolean }> = [];
  // #4454: explicit --files paths skipped because they were missing from disk
  // (the #2014 guard below). Tracked so the caller can tell a partial commit
  // from a complete one instead of an unqualified `committed: true`.
  const skippedFiles: string[] = [];
  // Paths already in the index BEFORE this call. On a staging failure the
  // rollback below unstages only what THIS call added — unstaging a path the
  // caller had staged themselves would destroy their work.
  // `-z`: without it `core.quotePath` renders a non-ASCII name as
  // `"caf\303\251.md"`, which never equals the raw path in `stagedPaths`, so
  // the rollback below would treat a caller-pre-staged `café.md` as this
  // call's own and unstage it (#4208 review, driven).
  // `--relative`: `diff --cached` prints REPO-relative paths whatever the cwd,
  // while `stagedPaths` holds the caller's own cwd-relative names. In a project
  // nested inside its repo (`<repo>/sub/.planning/...`) the two name spaces
  // never intersect, so `preStaged` matched NOTHING and the rollback unstaged
  // every path including the caller's own pre-staged work. Driven on a nested
  // fixture: a caller-staged deletion vanished from `diff --cached` after an
  // unrelated declaration failed. Pre-existing -- it governs the `--files` side
  // too -- and a no-op when the project IS the repo root.
  const preStaged = new Set(
    execGit(['diff', '--cached', '--name-only', '-z', '--relative'], { cwd })
      .stdout.split('\0').filter(Boolean),
  );
  for (const file of filesToStage) {
    const fullPath = path.resolve(cwd, file);
    if (!fs.existsSync(fullPath)) {
      if (explicitFiles) {
        // Caller passed an explicit --files list: missing files are skipped.
        // Staging a deletion here would silently remove tracked planning files
        // (e.g. STATE.md, ROADMAP.md) when they are temporarily absent (#2014).
        // #4454: record what was skipped so the caller can tell a partial
        // commit from a complete one, instead of an unqualified success.
        skippedFiles.push(file);
        continue;
      }
      // Default mode (staging all of .planning/): stage the deletion so
      // removed planning files are not left dangling in the index.
      // This mutates the index exactly like `git add` does, so it fails closed
      // the same way — an unwritable index must not be swallowed here either.
      // `--ignore-unmatch` already makes "no such path" a success, so a non-zero
      // exit is a real I/O failure, not a missing file.
      const rmResult = execGit(['rm', '--cached', '--ignore-unmatch', '--', file], { cwd });
      if (rmResult.exitCode !== 0) {
        stagingFailures.push({
          file,
          error: rmResult.stderr || rmResult.stdout,
          timed_out: isSpawnTimeout(rmResult),
        });
      }
    } else {
      // #7888 (XX6): git 2.54.0 `add <folder>/<new file> :(exclude...)` stages nothing and exits 0, with any
      // exclusion (proved with git alone). Pass an exclusion only where the named path is, or can hold, the
      // silent folder it names; a named file outside it needs none.
      const relevant = excluded.filter((entry) => {
        const name = entry.slice(entry.indexOf(')') + 1).replace(/\\/g, '/');
        const named = file.replace(/\\/g, '/').replace(/\/+$/, '');
        if (named === '.' || named === '' || named === name) return true;
        const namedAbs = path.resolve(cwd, named);
        const nameAbs = path.resolve(cwd, name);
        return tryWithinRootLexical(namedAbs, nameAbs) !== null || tryWithinRootLexical(nameAbs, namedAbs) !== null;
      });
      const addResult = execGit(addWithExclusions([], [file], relevant), { cwd }); // #6256: `--` so a dash-leading path is never an option
      // Only record paths that actually staged — a failed `git add` (permissions,
      // out-of-repo edge) must not enter the commit pathspec (#2523). Mirrors
      // cmdCommitToSubrepo's exitCode-gated push. An exit 0 can still stage nothing (XX6): where an
      // exclusion was passed, a named file that still shows in `status` was not staged, and that is a
      // failure, not `nothing_to_commit`. Ignored files show nothing in `status`, so they keep their
      // present answer.
      const unstaged = ((): boolean => {
        // Only a single named file: a `status` of `.` or of a folder reads the whole tree below it,
        // including a silent submodule entry whose clean filter must not start (#7888, XX6).
        if (relevant.length === 0 || !fs.statSync(fullPath).isFile()) return false;
        const records = execGit(['status', '--porcelain', '-z', '--untracked-files=all', '--', literalPathspec(file)], { cwd }).stdout.split('\0');
        for (let i = 0; i < records.length; i += 1) {
          const record = records[i] ?? '';
          if (record.length < 3 || record[2] !== ' ') continue;
          // Only the worktree side (Y) matters: a staged-only entry (`A `, `M `) is staged.
          if (record[1] !== ' ') return true;
          if (record[0] === 'R' || record[0] === 'C') i += 1;
        }
        return false;
      })();
      if (addResult.exitCode === 0 && unstaged) {
        stagingFailures.push({
          file,
          error: 'git add exited 0 but did not stage the file',
          timed_out: false,
        });
      } else if (addResult.exitCode === 0) {
        stagedPaths.push(file);
      } else {
        stagingFailures.push({
          file,
          error: addResult.stderr || addResult.stdout,
          // The projection exposes a timeout distinctly (#2608 AC5); this uses
          // the shared isSpawnTimeout predicate (shell-command-projection.cts)
          // also used by worktree-safety.cts and worktree-base-ref.cts (#3050).
          timed_out: isSpawnTimeout(addResult),
        });
      }
    }
  }

  // #4208: caller-declared removals -- see stageDeclaredRemovals.
  const declaredRemovals = stageDeclaredRemovals(cwd, removedDeclared);
  const removedEntries = declaredRemovals.removedEntries;
  stagingFailures.push(...declaredRemovals.failures);
  stagedPaths.push(...declaredRemovals.removedPathspec);
  // A REMOVAL'S PATH IS A PATH DOWNSTREAM TOO. Literalising the staging alone
  // does not protect the COMMIT's own pathspec: with a tracked file literally
  // named `.planning/*.md` declared removed beside a MODIFIED `peer.md`, the
  // `git commit -- <paths>` below globs and commits `M peer.md` the caller
  // never declared — the sweep this flag exists to remove, arriving one step
  // later. Driven. Only the removal-derived entries are literalised: `--files`
  // entries keep whatever pathspec behaviour they have today, which is not this
  // change's to alter.
  const removalPathspecs = new Set(declaredRemovals.removedPathspec);
  const asPathspec = (p: string): string => (removalPathspecs.has(p) ? literalPathspec(p) : p);

  // Put every entry this call removed back, exactly — mode and blob. Called
  // from EVERY exit that mutated the index and then records nothing, not just
  // the staging-failure rollback: a `git rm --cached` that SUCCEEDS is still an
  // index mutation this call owns, and an exit reporting `nothing_to_commit`
  // tells the caller no state changed. Leaving the removal staged there makes
  // that report false and hands the removal to the caller's NEXT commit.
  // Returns FALSE when the restore itself failed. The rollback path below may
  // ignore that (it is already reporting a failure, and an unwritable index is
  // usually the failure being reported); the no-change exits may NOT. Reporting
  // `nothing_to_commit` over a removal we tried and FAILED to put back is the
  // same false "no state changed" this helper exists to prevent, surviving one
  // level down on the restore-failure path.
  // THREE outcomes, never two. `restored` and `not-restored` are observations;
  // `unverified` is the absence of one, and collapsing it into `not-restored`
  // asserts a failure that was never seen — the same conflation the removal
  // side's own probe already refuses one screen up.
  type RestoreVerdict = 'restored' | 'not-restored' | 'unverified';
  const restoreRemovedEntries = (): RestoreVerdict => {
    if (removedEntries.length === 0) return 'restored';
    execGit(['update-index', '--add', ...removedEntries.flatMap(e => ['--cacheinfo', `${e.mode},${e.sha},${e.path}`])], { cwd });
    // VERIFY BY READING THE INDEX BACK, never by the exit code. `execGit`
    // collapses a spawn timeout to a non-zero exit, and a killed `update-index`
    // can already have written the index — so an exit code answers "did the
    // command succeed", never "is the entry back". Driven: a post-index-change
    // hook outliving the timeout made the restore report failure over an index
    // it had in fact restored, publishing a disclosure that was simply false.
    //
    // `-z` IS LOAD-BEARING, and its absence is the #2014-era defect this PR
    // already fixed once for `preStaged`: without it `core.quotePath` renders a
    // non-ASCII name as `"caf\303\251.md"`, which never equals the raw path, so
    // an exactly-restored `café.md` (and any name carrying a tab or a newline)
    // read as NOT restored. Driven on all three shapes.
    const back = execGit(['ls-files', '-s', '-z', '--', ...removedEntries.map(e => literalPathspec(e.path))], { cwd });
    if (back.exitCode !== 0) return 'unverified';   // no observation — never an assertion of failure
    // COMPARE THE WHOLE ENTRY, not just the path. `--cacheinfo` restores mode,
    // blob and stage; a path present at a DIFFERENT mode or blob is not the
    // entry this call removed. Driven: a hook that rewrote the restored entry
    // 100644 -> 100755 was reported as restored by a path-only test.
    const present = new Map<string, string>();
    for (const rec of back.stdout.split('\0')) {
      if (rec === '') continue;
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      present.set(rec.slice(tab + 1), rec.slice(0, tab));
    }
    const ok = removedEntries.every(e => present.get(e.path) === `${e.mode} ${e.sha} 0`);
    return ok ? 'restored' : 'not-restored';
  };
  // The no-change exits' shared arm: restore, and if the restore failed, say so
  // instead of claiming nothing changed. `staging_failed` is the honest reason —
  // the index carries a mutation this call made and could not undo.
  const removalsLeftStaged = (verdict: 'not-restored' | 'unverified') => ({
    committed: false,
    hash: null,
    reason: 'staging_failed',
    file: removedEntries[0]?.path ?? null,
    error: verdict === 'not-restored'
      ? `declared removal(s) staged but could not be restored after the commit recorded nothing: ${removedEntries.map(e => e.path).join(', ')}`
      : `declared removal(s) staged and the restore could NOT be VERIFIED after the commit recorded nothing: ${removedEntries.map(e => e.path).join(', ')}`,
    failures: removedEntries.map(e => ({
      file: e.path,
      error: verdict === 'not-restored'
        ? 'update-index --cacheinfo restore failed'
        : 'update-index --cacheinfo restore could not be verified — the index was not readable',
      timed_out: false,
    })),
  });

  // #2608: fail closed before `git commit` runs. Checked ahead of the
  // nothing_to_commit branch below so a run where EVERY path failed to stage
  // reports the staging cause rather than "nothing to commit", and ahead of the
  // commit itself so a multi-file scope never partially commits the subset that
  // happened to stage.
  if (stagingFailures.length > 0) {
    // Fail closed AND clean. Without this the paths that DID stage stay in the
    // index with no commit made, so the next bare `git commit` sweeps them up —
    // the same silent partial commit this fix exists to prevent, deferred one
    // step. Mirrors cmdPrSubrepo's rollback-then-error convention. Only paths
    // this call staged are unstaged (preStaged is excluded), and the reset is
    // best-effort: if the index is unwritable — the very failure being reported
    // — the reset cannot succeed either, and the staging error is still what
    // gets returned.
    const removedPaths = new Set(removedEntries.map(e => e.path));
    const toUnstage = stagedPaths.filter(p => !preStaged.has(p) && !removedPaths.has(p));
    if (toUnstage.length > 0) {
      // `asPathspec` here too. This reset is the LAST place a removal-derived
      // name reaches git as a pathspec, and it is the most damaging: driven,
      // a wildcard-named entry that slipped into `toUnstage` globbed and
      // unstaged the CALLER'S OWN pre-staged deletion and modification, then
      // reported only the contradiction that triggered the rollback.
      execGit(['reset', '-q', '--', ...toUnstage.map(asPathspec)], { cwd });
    }
    // Removals are restored from the recorded entries, never via `reset`
    // (no HEAD to reset to on an unborn branch; not the pre-staged blob when
    // the caller had one) — and unconditionally, since a removal this call
    // performed is this call's to undo whether or not the path was pre-staged.
    // DISCLOSE a failed restore here too. The earlier reading -- that this exit
    // is already reporting a failure, so the restore's result adds nothing --
    // is wrong, and the counterexample is the ordinary one: the reported
    // failure is usually a DIFFERENT cause (a contradictory declaration, a
    // reappeared path), so a caller reading `failures` sees only that cause
    // and learns nothing about the removal still sitting in its index. Append
    // rather than replace: the original failure is still the reason.
    const restoreVerdict = restoreRemovedEntries();
    const failures = restoreVerdict === 'restored'
      ? stagingFailures
      : [...stagingFailures, ...removedEntries.map(e => ({
          file: e.path,
          error: restoreVerdict === 'not-restored'
            ? 'staged removal could NOT be restored during rollback — it is still staged in the index'
            : 'staged removal was rolled back but the result could NOT be VERIFIED — the index was not readable',
          timed_out: false,
        }))];
    const first = stagingFailures[0];
    const result = {
      committed: false,
      hash: null,
      reason: first.timed_out ? 'staging_timeout' : 'staging_failed',
      file: first.file,
      error: first.error,
      failures,
    };
    output(result, raw, 'failed');
    return;
  }

  // Commit — when the caller declared a scope (--files), append a pathspec so
  // only the declared files land in the commit, not the entire index (#2112).
  // The pathspec uses stagedPaths (not filesToStage) so skipped missing files
  // are excluded — otherwise git would record them as deletions (#2014).
  // During a merge, git refuses partial commits — fall back to a bare commit.
  // --amend is left without a pathspec: amending with -- <paths> is a different
  // operation that rewrites the tip with only those paths.
  const mergeHeadProbe = execGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd });
  const isMergeInProgress = mergeHeadProbe.exitCode === 0;
  // PROVENANCE FOR THIS WHOLE BLOCK: every behavioural claim below was DRIVEN
  // against git 2.54, not reasoned by analogy. Individual claims state what was
  // observed and omit the version; where a claim is version-SENSITIVE rather
  // than merely version-observed, it says so at the claim.
  //
  // #3776: git refuses a PARTIAL commit (`git commit -- <paths>`) while a merge
  // or a cherry-pick is in progress, so in those states the pathspec describes
  // nothing about what would actually land and the empty-diff decision below
  // must not be made from it. The three sequencer states do NOT agree:
  //   MERGE_HEAD        -> `fatal: cannot do a partial commit during a merge.`
  //   CHERRY_PICK_HEAD  -> `fatal: cannot do a partial commit during a cherry-pick.`
  //   REVERT_HEAD       -> permitted; behaves like an ordinary commit.
  // REVERT_HEAD is therefore deliberately absent: including it would suppress
  // this fix during a revert, reintroducing the very misreport it removes.
  // `canScope` below keeps its narrower merge-only test on purpose — widening it
  // would change pre-existing cherry-pick behaviour, which is outside this fix.
  // Only the scoped, non-amend call can return through the guard below, so the
  // cherry-pick probe and the guard's own probes are gated on that — an
  // unscoped commit or an --amend would otherwise pay for git invocations whose
  // answer it can never use. The MERGE_HEAD probe above predates this fix and
  // stays unconditional: `canScope` needs it on every path.
  // A non-zero exit from either sequencer probe means "not in that state" AND
  // "the probe never answered" — `execGit` surfaces a spawn timeout as
  // `exitCode: 1` (`_spawnResult`: `result.status ?? 1`), which is the exact
  // code `rev-parse --verify` returns for a ref that does not exist. Conflating
  // them is the one path in this fix that does NOT fail toward the old
  // behaviour: a timeout during a real merge would leave `partialCommitRefused`
  // false, the guard would decide `nothing_to_commit` from a pathspec git will
  // not honour, and the merge would be silently abandoned where it previously
  // reported a loud `commit_failed`. So an unanswered probe is treated as
  // "assume the partial commit would be refused" — the conservative reading,
  // which falls through to `git commit` and lets git speak for itself.
  //
  // This is deliberately routed into `partialCommitRefused` ONLY, never into
  // `isMergeInProgress`: that flag also feeds the pre-existing `canScope` below,
  // where a spurious timeout would convert a scoped commit into a bare one and
  // record the whole index instead of the named paths. Suppressing a misreport
  // must not be paid for by committing content the caller never named.
  const guardApplies = explicitFiles && !amend;
  const cherryPickProbe = guardApplies
    ? execGit(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { cwd })
    : null;
  const partialCommitRefused = isMergeInProgress
    || isSpawnTimeout(mergeHeadProbe)
    || (cherryPickProbe !== null
      && (cherryPickProbe.exitCode === 0 || isSpawnTimeout(cherryPickProbe)));
  // `stagedPaths` records paths whose `git add` exited 0 — that is "did
  // staging succeed", not "is there anything to commit". Staging an
  // already-committed, unmodified file succeeds while contributing no diff, so
  // `length === 0` is reachable only when EVERY named path was missing from
  // disk. For the ordinary empty-diff case control fell through to `git commit`,
  // and the only thing converting that back to `nothing_to_commit` was the
  // string match on git's output below — which a rejecting pre-commit hook
  // pre-empts, because git runs the hook before it decides there is nothing to
  // commit. The caller was then handed `commit_failed` carrying a gate message
  // about a commit that had nothing to gate. Ask git whether the named paths
  // actually differ instead. Three things about that probe are load-bearing:
  //  - it compares the WORKING TREE to HEAD (`diff HEAD`), not the index
  //    (`diff --cached`). `git commit -- <paths>` is a partial commit: it takes
  //    the working-tree content of those paths and ignores what is staged. A
  //    probe against the index therefore answers a different question than the
  //    commit asks, and a working-tree write landing between the `git add`
  //    above and this line — another process in a shared checkout — would make
  //    the index say "empty" while the commit would still have recorded the new
  //    content. Driven: `diff --cached` rc 0 and `diff HEAD` rc 1 on the same
  //    path, with `git commit -- <path>` then committing it.
  //  - the `length === 0` short-circuit keeps the all-missing-paths case exact.
  //    Spreading an empty array yields a pathspec-less `diff`, which tests the
  //    WHOLE tree — unrelated work elsewhere would then suppress the guard and
  //    regress the skip-missing contract (#2014).
  //    It is deliberately NOT gated on `partialCommitRefused`, and gating it
  //    would be a REGRESSION rather than a hardening. With every named path
  //    missing, `stagedPaths` is empty, so `canScope` is false and the
  //    fall-through reaches a BARE `git commit` — which git PERMITS during a
  //    merge, and which then CONCLUDES that merge: rc 0, a two-parent merge
  //    commit recording the entire index, under a message naming a path that
  //    does not exist, reported to the caller as `committed: true` (driven).
  //    Today's answer writes nothing at all. That is the same trade the timeout
  //    routing above already refuses — a misreport must not be paid for by
  //    committing content the caller never named — which is why the sequencer
  //    states gate the DIFF branch only. The behaviour is also PRE-EXISTING and
  //    unchanged by this fix: before it the identical short-circuit ran ABOVE
  //    the MERGE_HEAD probe, so it never consulted the sequencer either. The
  //    residual it leaves — a merge held open behind a `nothing_to_commit`
  //    report — is offered as a separate issue with the other three, not folded
  //    in here. Both sequencer shapes are pinned in
  //    tests/commit-files-pathspec.test.cjs.
  //  - `!partialCommitRefused`: see above — deciding "nothing to commit" from a
  //    pathspec git will not honour would abandon an in-progress merge, so those
  //    states keep their pre-existing behaviour untouched.
  //  - the probe is pinned against user configuration that would make `git diff`
  //    answer a DIFFERENT question than `git commit -- <paths>` asks. `git diff`
  //    is porcelain and honours settings the commit does not, so without these
  //    flags a caller's config decides whether the guard fires. Each vector
  //    below was driven with the paired `git commit -- <path>` confirmed to
  //    record the change the probe reported as absent:
  //      `diff.ignoreSubmodules=all`   -> a gitlink bump is invisible to the probe
  //      `.gitmodules` `ignore = all`  -> the same, and it needs NO local config:
  //                                       it is checked in, so it arrives with a
  //                                       clone
  //      `diff=<driver>` + `textconv`  -> two different blobs converge to one
  //                                       text, so the probe sees no change at
  //                                       all; no submodule involved
  //    `--ignore-submodules=dirty` rather than `=none`, because `dirty` is what
  //    a partial commit of a submodule path actually means: it records the
  //    GITLINK, and the gitlink moves only when the submodule's HEAD does. Under
  //    `=none` a merely dirty submodule WORKTREE reports a difference the commit
  //    would not record, sending an empty call back to `git commit` — the #3776
  //    misreport, re-entered from the other side. `dirty` still overrides both
  //    `diff.ignoreSubmodules` and a checked-in `.gitmodules` `ignore`, so the
  //    gitlink vectors above stay closed (driven: rc 1 under every one of them).
  //    `--no-ext-diff` is deliberately absent: `--quiet` short-circuits ahead of
  //    an external diff driver, so an external `diff.<driver>.command` cannot
  //    invert the probe (driven: rc 1 with and without the flag).
  // Any other non-zero exit from the probe (a genuine git error, or an unborn
  // HEAD) leaves the guard shut and falls through to the commit — failing toward
  // today's path rather than manufacturing a no-op.
  // THE ONE STATE WHERE `git diff` AND `git commit -- <paths>` GENUINELY DISAGREE.
  // `--assume-unchanged` tells git to skip the worktree stat for a path, so
  // `git add` stages nothing and BOTH diff forms report no difference — while
  // `git commit -- <path>` reads the working tree directly and records it
  // (driven: probe rc 0, commit rc 0, new content in the tree). Left
  // to the diff probe alone the guard reports `nothing_to_commit` about content
  // the caller explicitly named in `--files` and git would have written. #3776
  // is a purely diagnostic bug — nothing is corrupted and no wrong commit is
  // made — so suppressing its misreport must not be paid for by dropping named
  // content. The same rule the timeout routing already follows one block up.
  //
  // `git ls-files -v` is the discriminator for the STATE: it tags an
  // assume-unchanged path with a LOWERCASE letter (`h`), where
  // `--skip-worktree` is an uppercase `S` and never reaches THIS branch:
  // `git add` exits 1 under it, so a present-but-modified skip-worktree path
  // fails closed as `staging_failed` above the guard. (An ABSENT one is skipped
  // before `git add` runs at all per #2014, and is answered by the
  // `stagedPaths.length === 0` arm above — correctly, and exactly as it was
  // pre-fix. Both shapes are pinned.)
  //
  // Then ASK GIT, rather than reconstructing its answer. `git commit --dry-run`
  // is the same decision the real commit makes, and `--no-verify` is what keeps
  // it a DECISION rather than an execution. git 2.54 already declines to run
  // `pre-commit` on a dry run (driven: a rejecting one neither fires nor writes
  // its marker), which is the property that matters here, because a firing
  // `pre-commit` is the whole of #3776 — but that is an observed behaviour of
  // one version, and the failure it would produce on a version that differs is
  // SILENT. A `pre-commit` that fires and rejects exits 1, the same code git
  // returns for `nothing to record`, so the closure below would read it as a
  // CONFIRMED empty answer, drop the content the caller named, and report
  // `nothing_to_commit` — #3776's exact shape, in #3776's exact configuration.
  // `--no-verify` forecloses that structurally instead of resting on the
  // version, and is behaviour-neutral where the version already agrees (driven:
  // rc 0 would-record / rc 1 nothing, identical with and without it). This is
  // VERSION-SENSITIVE reasoning, hence stated at the claim per the provenance
  // note above.
  //
  // It is still NOT hook-free in general, and `--no-verify` does not widen that
  // claim: `post-index-change` fires on this call with or without the flag
  // (driven both ways), so a repo using that hook sees TWO extra invocations
  // for the probe — git fires it twice per `commit --dry-run`, and twice again
  // for the real commit (driven: 2/2/2 across flagged probe, unflagged probe
  // and real commit). Stated rather than claimed away; the narrower
  // claim is the true one. `--porcelain` keeps the output to a couple
  // of machine-readable lines instead of a full status listing — the rc is
  // identical either way (driven: 0 would-record / 1 nothing), but the plain
  // form prints every untracked path, which on a large tree is output this
  // probe has no use for and `execGit` would have to buffer. rc 0 means the
  // commit would record something, so the guard must stand aside.
  //
  // Reconstructing it was tried and is WRONG in three measured ways, all of
  // them silent drops of named content. Comparing `git hash-object` against
  // `HEAD:<path>` misses a mode-only change (`chmod +x` leaves the blob
  // identical while `git commit -- <path>` records `100755`); it cannot hash a
  // submodule path at all (`fatal: Unable to hash sub`, while the commit
  // advances the gitlink); and the path it needs must be parsed out of
  // `ls-files` output, which `core.quotePath` renders as `"caf\303\251.md"`
  // by default, so the probe reads a filename that does not exist. Asking git
  // needs no path parsed and no case enumerated.
  //
  // Scoped to this branch on purpose. The diff probe above answers the ordinary
  // case cheaply and is pinned against the configuration vectors below; the
  // dry run is the heavier, exact answer, and it runs only when an
  // assume-unchanged path is actually present.
  //
  // The `ls-files` read is an OPTIMISATION, never a gate — so an unreadable one
  // must not decide anything. It exists only to keep the dry run off the hot
  // path when no assume-unchanged entry is present; when it cannot answer, the
  // dry run simply runs, because the dry run needs nothing from it. Both
  // failing-closed (drop the content) and failing-open (re-enter #3776) are
  // wrong answers to a question we can just ask directly.
  const assumeUnchangedWouldRecord = (): boolean => {
    const listed = execGit(['ls-files', '-v', '--', ...stagedPaths.map(asPathspec)], { cwd });
    // Only the TAG is read; the path is deliberately never parsed out — see the
    // `core.quotePath` note above, and the dry run below needs no path anyway.
    if (listed.exitCode === 0
      && !listed.stdout.split('\n').some((line) => /^[a-z] /.test(line))) return false;
    const dryRun = execGit(
      ['commit', '--dry-run', '--porcelain', '--no-verify', '-m', sanitizedMessage as string, '--', ...stagedPaths.map(asPathspec)],
      // Its status must not enter a silent folder, as the commit below does not (#7888).
      { cwd, ...(excluded.length > 0 ? { env: withGitConfig(process.env, 'diff.ignoreSubmodules', 'dirty') } : {}) },
    );
    // Only a CONFIRMED "nothing to record" closes the path: rc 1 from a git
    // that actually answered. This is the one probe in the guard whose rc 0
    // is the REASSURING answer, so it inverts the diff probe's safety: there
    // a timeout can only yield non-zero and reads as "not clean"; here
    // `execGit` collapses a spawn timeout (or any spawn error) to
    // `exitCode: 1` (`_spawnResult`: `result.status ?? 1`), byte-identical to
    // git's own "nothing to record" — and the guard then reports
    // `nothing_to_commit` about content it never asked git to write. Same
    // conflation the sequencer probes above defend against, same remedy: an
    // unanswered probe falls toward the commit, where git speaks for itself
    // (and a genuine error there is reported loudly, as it always was). rc 128
    // is likewise not an answer. Timeout kill of a dry run CAN leave a stale
    // `index.lock` behind (it refreshes the index); the real commit then
    // fails on it, loudly — never silently.
    if (isSpawnTimeout(dryRun) || dryRun.error !== null) return true;
    return dryRun.exitCode !== 1;
  };
  const nothingToCommit = guardApplies
    && (stagedPaths.length === 0
      || (!partialCommitRefused
        && execGit(
          ['diff', '--quiet', '--ignore-submodules=dirty', '--no-textconv', 'HEAD', '--', ...stagedPaths.map(asPathspec)],
          { cwd },
        ).exitCode === 0
        && !assumeUnchangedWouldRecord()));
  if (nothingToCommit) {
    // Nothing is being recorded, so any removal this call staged has no commit
    // to land in. Put it back before reporting no state change. Reachable on
    // two shapes, and keying on either one alone leaves the other broken:
    // an unborn HEAD (a removal never joins `stagedPaths`, so the pathspec is
    // empty), and a HEAD that simply does not carry the removed path -- an
    // index-only entry the caller `git add`ed but never committed, where the
    // `diff HEAD` probe reads clean because the path is absent on both sides.
    const rv = restoreRemovedEntries();
    if (rv !== 'restored') { output(removalsLeftStaged(rv), raw, 'failed'); return; }
    // #4454: an explicit --files list where every named path was missing
    // reaches this branch via `stagedPaths.length === 0` above — surface
    // which path(s) were the reason, same as the success result below.
    const result = {
      committed: false,
      hash: null,
      reason: 'nothing_to_commit',
      ...(skippedFiles.length > 0 ? { skipped_files: skippedFiles } : {}),
    };
    output(result, raw, 'nothing');
    return;
  }
  const canScope = explicitFiles && stagedPaths.length > 0 && !amend
    && !isMergeInProgress;
  const commitArgs = amend
    ? ['commit', '--amend', '--no-edit']
    : ['commit', '-m', sanitizedMessage as string];
  if (noVerify) commitArgs.push('--no-verify');
  if (canScope) {
    commitArgs.push('--', ...stagedPaths.map(asPathspec));
  }
  // #3859 follow-up: on git 2.39.5 (confirmed on the CI Linux bench image,
  // ghcr.io/open-gsd/gsd-tester-linux:v1.8.0-node24; NOT reproducible on git
  // 2.50.1) `git commit` itself — not just `git diff` — consults
  // `diff.ignoreSubmodules` when deciding whether there is anything to
  // record. With a local `diff.ignoreSubmodules=all` and a submodule gitlink
  // genuinely bumped, that git version silently REFUSES the commit (prints a
  // `git status`-style "Changes to be committed" dump and exits 1, having
  // written nothing) even though the diff probe above (already pinned with
  // its own `--ignore-submodules=dirty`) correctly reported the change as
  // present. The result was misclassified as generic `commit_failed` because
  // git's refusal text does not contain "nothing to commit".
  // Originally scoped to `canScope` on the assumption that only a
  // PATHSPEC-LIMITED `git commit -- <paths>` exercises this git internal
  // path. That assumption was wrong: reproduced directly against the pinned
  // v1.8.0-node24 tester image, a bare WHOLE-INDEX `git commit -m ...` (no
  // pathspec at all) is refused identically when the only staged change is a
  // submodule gitlink and `diff.ignoreSubmodules=all` — git's "nothing to
  // commit" check is a real diff (HEAD vs. index) honouring
  // `diff.ignoreSubmodules` regardless of whether a pathspec narrows it.
  // `--amend` is the one shape confirmed NOT to hit this: it always
  // recreates the commit from the current index and never runs the
  // empty-diff refusal a plain `git commit` does, override or not. The
  // override is therefore applied unconditionally here (not gated on
  // `canScope`) — it is a documented no-op everywhere it is not needed
  // (dry-run, git 2.50.1, and `--amend` already behave this way with or
  // without it; see `#3859 follow-up (canScope gap)` regression tests).
  // The override rides in via `GIT_CONFIG_*` env vars rather than a `-c`
  // argv flag so `commitArgs[0]` stays `'commit'` — several #3859 regression
  // tests assert on the raw argv captured at the `execGit` seam (e.g.
  // `gitCalls.some((a) => a[0] === 'commit')`), and a leading `-c` would shift
  // every element and break that pinning. Same override the probe already
  // carries, so the two can never disagree again.
  const commitEnv = withGitConfig(process.env, 'diff.ignoreSubmodules', 'dirty');
  // #3886: `git commit` runs pre-commit hooks (husky/lint-staged routinely
  // idles ~4s on Windows before any task) — 10s is too tight, and a timeout
  // kill is NOT an ordinary failure. Bound comes from `git.commit_timeout_ms`
  // (default 30 s, #5231).
  const commitTimeout = commitTimeoutMs(config.commit_timeout_ms);
  const commitResult = execGit(commitArgs, { cwd, env: commitEnv, timeout: commitTimeout });
  if (commitResult.exitCode !== 0) {
    // #3886: a SIGTERM'd git commit is a timeout, not commit_failed — the
    // partial stderr it flushed (often incidental CRLF warnings) is noise,
    // and the kill can leave a stale index.lock that blocks the next
    // attempt. Report the distinct reason and surface the lock path.
    if (isSpawnTimeout(commitResult)) {
      const result = {
        committed: false,
        hash: null,
        reason: 'commit_timeout',
        timed_out: true,
        error: commitTimeoutMessage(cwd, commitTimeout, commitResult.stderr, commitResult.stdout),
      };
      output(result, raw, 'failed');
      return;
    }
    if (commitResult.stdout.includes('nothing to commit') || commitResult.stderr.includes('nothing to commit')) {
      // Same reading as the guard above: git recorded nothing, so a removal
      // this call staged must not be left behind under a `nothing_to_commit`
      // report. The failure exits below are deliberately NOT restored -- they
      // report a failure rather than "no state changed", and the addition side
      // leaves its own staged paths in place there too.
      const rv = restoreRemovedEntries();
      if (rv !== 'restored') { output(removalsLeftStaged(rv), raw, 'failed'); return; }
      // #4454: this is the residual window the surrounding comments already
      // document (a partial skip + partialCommitRefused bypassing the diff
      // probe + git's own empty-commit refusal) — skippedFiles can be
      // non-empty here too, and omitting it would be the same misreport
      // this fix exists to close, just on the other branch that reaches
      // "nothing to commit".
      const result = {
        committed: false,
        hash: null,
        reason: 'nothing_to_commit',
        ...(skippedFiles.length > 0 ? { skipped_files: skippedFiles } : {}),
      };
      output(result, raw, 'nothing');
      return;
    }
    const result = {
      committed: false,
      hash: null,
      reason: 'commit_failed',
      error: commitResult.stderr || commitResult.stdout,
    };
    output(result, raw, 'failed');
    return;
  }

  // Get short hash
  const hashResult = execGit(['rev-parse', '--short', 'HEAD'], { cwd });
  const hash = hashResult.exitCode === 0 ? hashResult.stdout : null;
  // #4454: report explicit --files paths that were skipped as missing (the
  // #2014 guard above) so a caller can tell a partial commit from a complete
  // one, without changing the payload shape when nothing was skipped.
  const result = {
    committed: true,
    hash,
    reason: 'committed',
    ...(skippedFiles.length > 0 ? { skipped_files: skippedFiles } : {}),
  };
  output(result, raw, hash || 'committed');
}

/**
 * Route a list of changed files to their sub-repo prefixes.
 *
 * Bucket sub-repos by their first path segment (#311). Any file that matches a
 * sub-repo prefix must share that sub-repo's first segment, so we only scan
 * the (small) same-first-segment bucket instead of all sub-repos. Within that
 * bucket all candidates are scanned to find the longest (most-specific)
 * matching prefix, so nested sub_repos (e.g. ['packages', 'packages/core'])
 * route to the deepest match regardless of sub_repos array order (#391).
 *
 * @param files    - changed file paths (relative to project root)
 * @param subRepos - sub-repo path prefixes from config.sub_repos
 */
function groupFilesBySubrepo(files: string[], subRepos: string[]): GroupFilesBySubrepoResult {
  const reposByFirstSeg = new Map<string, string[]>();
  for (const repo of subRepos) {
    const firstSeg = String(repo).split('/')[0];
    let bucket = reposByFirstSeg.get(firstSeg);
    if (!bucket) { bucket = []; reposByFirstSeg.set(firstSeg, bucket); }
    bucket.push(repo);
  }
  const grouped: Record<string, string[]> = {};
  const unmatched: string[] = [];
  for (const file of files) {
    const candidates = reposByFirstSeg.get(file.split('/')[0]);
    // Select the longest (most-specific) matching sub-repo prefix so nested
    // sub_repos (e.g. ['packages', 'packages/core']) route correctly regardless
    // of array order. (#391) String() guards the length read so non-string
    // entries never throw, matching the tolerance of the prior `.find` path.
    let match: string | undefined;
    let matchLen = -1;
    if (candidates) {
      for (const repo of candidates) {
        if (file.startsWith(repo + '/')) { // allow-handrolled-containment: sub-repo file grouping, not a safety decision
          const repoLen = String(repo).length;
          if (repoLen > matchLen) {
            match = repo;
            matchLen = repoLen;
          }
        }
      }
    }
    if (match) {
      (grouped[match] ||= []).push(file);
    } else {
      unmatched.push(file);
    }
  }
  return { grouped, unmatched };
}

/** #8113: stop unless the listed folder `repo` (at `dir`) is a repository of its own. Call before git runs there. */
function requireOwnRepository(repo: string, dir: string): void {
  const own = probeOwnRepository(dir, execGit);
  if (own.kind === 'own') return;
  if (own.kind === 'unreadable') error(`The \`.git\` entry of sub-repo "${repo}" cannot be read (${own.reason}).`);
  if (own.kind === 'no-answer' && isSpawnTimeout(own.result)) error(`git rev-parse timed out in sub-repo "${repo}"`);
  if (own.kind === 'no-answer') {
    error(`git could not read the repository of sub-repo "${repo}".${own.result.stderr ? ` git: ${own.result.stderr}` : ''}`);
  }
  if (own.kind === 'other-top-level') error(`Sub-repo "${repo}" has a \`.git\` entry, but git uses a different folder as its top level.`);
  error(`Sub-repo "${repo}" is not a git repository of its own. Run \`git init\` in it, or remove it from planning.sub_repos.`);
}

/**
 * Stop unless each listed folder of `repos` is inside the workspace root and is a repository of its own.
 * #7875: the names come from the project config. Each path is checked before git runs in any of them.
 */
function requireOwnSubRepos(repos: string[], cwd: string): void {
  for (const repo of repos) {
    if (tryWithinRoot(repo, cwd) === null || namesGitEntry(repo.replace(/\\/g, '/'))) {
      error(`Sub-repo path is unsafe: "${repo}" in sub_repos is not a folder inside the workspace root`);
    }
  }
  for (const repo of repos) requireOwnRepository(repo, path.join(cwd, repo));
}

function cmdCommitToSubrepo(ctx: ProjectContext, message: string | undefined, files: string[] | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdCommitToSubrepo');
  // ADR-4908 §3: `sub_repos` names are relative to the workspace that holds `.planning`.
  const cwd = ctx.projectRoot;
  if (!message) {
    error('commit message required');
  }

  // #8113: loadConfig can replace the written list by the detected folders, and writes config.json. So a
  // written folder that a file of this call uses is judged before loadConfig.
  const spelled = (files ?? []).map((file) => path.posix.normalize(file.replace(/\\/g, '/')));
  const written = Object.keys(groupFilesBySubrepo(spelled, readSubRepoNames(ctx, { tolerant: true })).grouped);
  requireOwnSubRepos(written, cwd);

  const config = loadConfig(ctx);
  const commitTimeout = commitTimeoutMs(config.commit_timeout_ms);
  const subRepos = config['sub_repos'] as string[] | undefined;

  if (!subRepos || subRepos.length === 0) {
    error('no sub_repos configured in .planning/config.json');
  }

  if (!files || files.length === 0) {
    error('--files required for commit-to-subrepo');
  }

  // Group files by sub-repo prefix
  const { grouped, unmatched } = groupFilesBySubrepo(files, subRepos);

  if (unmatched.length > 0) {
    process.stderr.write(`Warning: ${unmatched.length} file(s) did not match any sub-repo prefix: ${unmatched.join(', ')}\n`);
  }

  requireOwnSubRepos(Object.keys(grouped).filter((repo) => !written.includes(repo)), cwd);

  const repos: Record<string, CommitToSubrepoRepoResult> = {};
  for (const [repo, repoFiles] of Object.entries(grouped)) {
    const repoCwd = path.join(cwd, repo);

    // Stage files (strip sub-repo prefix for paths relative to that repo)
    // #2608: this is the sub-repo twin of cmdCommit's staging loop and carried
    // the identical defect — a failed `git add` was dropped silently and the
    // function went straight on to commit the subset that happened to stage,
    // discarding git's stderr. Fails closed per-repo, with the same rollback of
    // only what this call staged.
    const preStagedSub = new Set(
      execGit(['diff', '--cached', '--name-only'], { cwd: repoCwd })
        .stdout.split('\n').map(s => s.trim()).filter(Boolean),
    );
    const stagedRelPaths: string[] = [];
    const subStagingFailures: Array<{ file: string; error: string; timed_out: boolean }> = [];
    for (const file of repoFiles) {
      const relativePath = file.slice(repo.length + 1);
      const addResult = execGit(['add', '--', relativePath], { cwd: repoCwd }); // #6256
      if (addResult.exitCode === 0) {
        stagedRelPaths.push(relativePath);
      } else {
        subStagingFailures.push({
          file,
          error: addResult.stderr || addResult.stdout,
          timed_out: isSpawnTimeout(addResult),
        });
      }
    }
    if (subStagingFailures.length > 0) {
      const toUnstageSub = stagedRelPaths.filter(p => !preStagedSub.has(p));
      if (toUnstageSub.length > 0) {
        execGit(['reset', '-q', '--', ...toUnstageSub], { cwd: repoCwd });
      }
      const firstSub = subStagingFailures[0];
      repos[repo] = {
        committed: false,
        hash: null,
        files: repoFiles,
        reason: firstSub.timed_out ? 'staging_timeout' : 'staging_failed',
        error: firstSub.error,
      };
      continue;
    }

    // Commit — pathspec limits the commit to the staged files only (#2112)
    const isMergeInProgressSub = execGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repoCwd }).exitCode === 0;
    const canScopeSub = stagedRelPaths.length > 0 && !isMergeInProgressSub;
    const commitArgs = canScopeSub
      ? ['commit', '-m', message, '--', ...stagedRelPaths]
      : ['commit', '-m', message];
    // #3859 follow-up fix as cmdCommit above (line ~2081) — git 2.39.5 needs
    // this override for pathspec-scoped AND whole-index commits alike.
    const commitEnvSub = withGitConfig(process.env, 'diff.ignoreSubmodules', 'dirty');
    const commitResult = execGit(commitArgs, { cwd: repoCwd, timeout: commitTimeout, env: commitEnvSub });
    if (commitResult.exitCode !== 0) {
      if (isSpawnTimeout(commitResult)) {
        // #3886 (subrepo counterpart): timeout ≠ error; surface the stale-lock
        // path a killed commit can leave in the subrepo.
        repos[repo] = {
          committed: false,
          hash: null,
          files: repoFiles,
          reason: 'commit_timeout',
          timed_out: true,
          error: commitTimeoutMessage(repoCwd, commitTimeout, commitResult.stderr, commitResult.stdout),
        };
        continue;
      }
      if (commitResult.stdout.includes('nothing to commit') || commitResult.stderr.includes('nothing to commit')) {
        repos[repo] = { committed: false, hash: null, files: repoFiles, reason: 'nothing_to_commit' };
        continue;
      }
      repos[repo] = { committed: false, hash: null, files: repoFiles, reason: 'error', error: commitResult.stderr };
      continue;
    }

    // Get hash
    const hashResult = execGit(['rev-parse', '--short', 'HEAD'], { cwd: repoCwd });
    const hash = hashResult.exitCode === 0 ? hashResult.stdout : null;
    repos[repo] = { committed: true, hash, files: repoFiles };
  }

  const result = {
    committed: Object.values(repos).some(r => r.committed),
    repos,
    unmatched: unmatched.length > 0 ? unmatched : undefined,
  };
  output(result, raw, Object.entries(repos).map(([r, v]) => `${r}:${v.hash || 'skip'}`).join(' '));
}

/**
 * Prepare a sub-repo for a companion PR branch.
 *
 * Detects uncommitted changes, creates a new branch, stages every changed
 * file explicitly (never git add -A per universal-anti-patterns.md:44), commits,
 * and pushes with --set-upstream. Returns a structured result the workflow uses
 * to call `gh pr create`.
 *
 * On a stage/commit failure (nothing committed yet), the branch is deleted and
 * the caller is returned to the original HEAD so the repo is left clean. On a
 * push failure, the commit already exists — the branch is left in place instead
 * so the user's work is not lost; the error includes a retry instruction.
 */
function cmdPrSubrepo(
  ctx: ProjectContext,
  repo: string | undefined,
  branch: string | undefined,
  commitMessage: string | undefined,
  raw: boolean,
): void {
  requireProjectContext(ctx, 'cmdPrSubrepo');
  // ADR-4908 §3: the sub-repo is named relative to the workspace that holds `.planning`.
  const cwd = ctx.projectRoot;
  if (!repo) {
    error('--repo required');
  }
  if (!branch) {
    error('--branch required');
  }
  if (!commitMessage || commitMessage.startsWith('--')) {
    error('commit message required');
  }
  if (branch.startsWith('-')) {
    error(`Branch name must not start with '-': ${branch}`);
  }

  // 0. Security: validate repo path is contained within the workspace root.
  //    Uses security.cjs tryWithinRoot (symlink-safe realpathSync + startsWith guard)
  //    to reject ../escape, absolute paths, and symlink traversal.
  const repoContained = tryWithinRoot(repo, cwd);
  if (repoContained === null) {
    error(`Sub-repo path is unsafe: resolves outside the workspace root`);
  }
  const repoCwd = repoContained;
  if (!fs.existsSync(repoCwd)) {
    error(`Sub-repo not found: ${repoCwd}`);
  }
  requireOwnRepository(repo, repoCwd);
  // #5231: resolved before the branch is created and files are staged, so a config read cannot fail mid-mutation.
  // persist:false: pr-subrepo read no config before this key, and a read must not rewrite a legacy-shaped config.
  const commitTimeout = commitTimeoutMs(loadConfig(ctx, { persist: false }).commit_timeout_ms);

  // 1. Collect changed files via porcelain status — explicit, never git add -A.
  //    ?? (untracked) lines are excluded — only stage tracked modifications.
  // #3859 follow-up: `git status --porcelain` honors `diff.ignoreSubmodules`
  // the same way the empty-diff probe fixed for cmdCommit did — under a local
  // `diff.ignoreSubmodules=all`, a genuinely bumped submodule gitlink is
  // invisible here too, so `changedFiles` comes back empty and the function
  // reports `nothing_to_commit` before ever reaching the (now-fixed) commit
  // call. `--ignore-submodules=dirty` pins this the same way, reported
  // verbatim: `git -C repo status --porcelain` (no flag) shows nothing for a
  // pure gitlink bump under `diff.ignoreSubmodules=all`, while
  // `--ignore-submodules=dirty` reports ` M nested` (reproduced directly).
  const statusResult = execGit(
    ['-c', 'core.quotePath=false', 'status', '--porcelain', '--ignore-submodules=dirty'],
    { cwd: repoCwd },
  );
  if (statusResult.exitCode !== 0) {
    error(`git status failed in ${repo}: ${statusResult.stderr}`);
  }

  // Parse porcelain output into two lists:
  //   changedFiles — all affected paths (old + new for renames) → goes into result.files
  //   filesToStage — paths to pass to git add (rename old-paths are already staged by
  //                  the rename op and no longer exist in the worktree; only add new paths)
  const changedFiles: string[] = [];
  const filesToStage: string[] = [];
  for (const line of statusResult.stdout.split('\n').filter(Boolean).filter(l => !l.startsWith('??'))) {
    // execGit trims the entire stdout string, which may strip the leading X-status
    // space from the first output line. Normalize before slicing.
    const normalized = line.trimStart();
    const file = normalized.slice(2).trim();
    const arrowIdx = file.indexOf(' -> ');
    if (arrowIdx !== -1) {
      const oldPath = file.slice(0, arrowIdx).trim();
      const newPath = file.slice(arrowIdx + 4).trim();
      changedFiles.push(oldPath, newPath);
      filesToStage.push(newPath); // old path already staged; worktree no longer has it
    } else {
      changedFiles.push(file);
      filesToStage.push(file);
    }
  }

  if (changedFiles.length === 0) {
    output(
      { ok: true, repo, branch, committed: false, reason: 'nothing_to_commit', files: [] },
      raw,
      'nothing_to_commit',
    );
    return;
  }

  // 2. Guard: refuse if branch already exists — checkout -b is non-idempotent
  const branchCheck = execGit(['rev-parse', '--verify', branch], { cwd: repoCwd });
  if (branchCheck.exitCode === 0) {
    error(`Branch already exists in ${repo}: ${branch}. Delete it first or choose a unique name.`);
  }

  // Capture current HEAD before switching so rollback can return explicitly.
  // git checkout - fails on a fresh single-branch repo with no prior HEAD.
  const prevBranchResult = execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoCwd });
  const prevBranchName = prevBranchResult.exitCode === 0 ? prevBranchResult.stdout.trim() : null;

  // 3. Create branch
  const checkoutResult = execGit(['checkout', '-b', branch], { cwd: repoCwd });
  if (checkoutResult.exitCode !== 0) {
    error(`Failed to create branch ${branch} in ${repo}: ${checkoutResult.stderr}`);
  }

  // Helper: rollback the created branch and return to the previous HEAD.
  const rollback = (): void => {
    if (prevBranchName) {
      execGit(['checkout', prevBranchName], { cwd: repoCwd });
    }
    execGit(['branch', '-D', branch], { cwd: repoCwd });
  };

  // 4. Stage explicit files (never git add -A per universal-anti-patterns.md:44)
  for (const file of filesToStage) {
    const addResult = execGit(['add', '--', file], { cwd: repoCwd });
    if (addResult.exitCode !== 0) {
      rollback();
      error(`Failed to stage ${file} in ${repo}: ${addResult.stderr}`);
    }
  }

  // 5. Commit — pathspec limits the commit to the staged files only (#2112).
  // changedFiles includes both old and new paths for renames so the full
  // rename is captured atomically (pathspec on newPath alone would leave the
  // deletion of oldPath stranded in the index).
  const isMergeInProgressPr = execGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repoCwd }).exitCode === 0;
  const canScopePr = changedFiles.length > 0 && !isMergeInProgressPr;
  const commitArgs = canScopePr
    ? ['commit', '-m', commitMessage, '--', ...changedFiles]
    : ['commit', '-m', commitMessage];
  // #3859 follow-up fix as cmdCommit above (line ~2081) — git 2.39.5 needs
  // this override for pathspec-scoped AND whole-index commits alike.
  const commitEnvPr = withGitConfig(process.env, 'diff.ignoreSubmodules', 'dirty');
  const commitResult = execGit(commitArgs, { cwd: repoCwd, timeout: commitTimeout, env: commitEnvPr });
  if (commitResult.exitCode !== 0) {
    rollback();
    if (isSpawnTimeout(commitResult)) {
      // #3886 (PR-subrepo counterpart): name the timeout and the stale lock
      // instead of echoing the killed hook's partial stderr.
      error(commitTimeoutHead(repoCwd, commitTimeout, repo));
    }
    error(`Failed to commit in ${repo}: ${commitResult.stderr}`);
  }

  // 6. Capture commit hash
  const hashResult = execGit(['rev-parse', '--short', 'HEAD'], { cwd: repoCwd });
  const commitHash = hashResult.exitCode === 0 ? hashResult.stdout.trim() : null;

  // 7. Capture remote URL and derive GitHub owner/repo slug for gh pr create
  const remoteResult = execGit(['remote', 'get-url', 'origin'], { cwd: repoCwd });
  const remoteUrl = remoteResult.exitCode === 0 ? remoteResult.stdout.trim() : null;
  let remoteSlug: string | null = null;
  if (remoteUrl) {
    const m = remoteUrl.match(/github\.com[:/](.+?)(?:\.git)?$/);
    remoteSlug = m ? m[1] : null;
  }

  // 8. Push with --set-upstream so gh pr create can find the branch.
  //    Network operation — use a longer timeout than the default 10 s.
  //    Do NOT rollback on push failure — the commit already exists on the local branch.
  //    Deleting the branch here would destroy the only ref holding the user's work.
  //    Leave the branch in place so the user can retry the push.
  //    The full ref: a leading `+` in a branch name means a force push in a refspec.
  const pushResult = execGit(['push', '--set-upstream', 'origin', `refs/heads/${branch}`], { cwd: repoCwd, timeout: 60_000 });
  if (pushResult.exitCode !== 0) {
    error(`Failed to push ${branch} in ${repo}: ${pushResult.stderr}\nBranch ${branch} was created locally — retry with: git -C ${shellSingleQuote(repo)} push --set-upstream origin ${shellSingleQuote(`refs/heads/${branch}`)}`);
  }

  const result = {
    ok: true,
    repo,
    branch,
    committed: true,
    files: changedFiles,
    commit_hash: commitHash,
    remote_url: remoteUrl,
    remote_slug: remoteSlug,
  };
  output(result, raw, `${repo}@${commitHash ?? 'unknown'}`);
}

function cmdSummaryExtract(ctx: ProjectContext, summaryPath: string | undefined, fields: string[] | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdSummaryExtract');
  const cwd = ctx.projectRoot;
  if (!summaryPath) {
    error('summary-path required for summary-extract');
  }

  // #5013: requireSafePath (not path.join) so an absolute summaryPath resolves to
  // that literal path instead of being concatenated onto cwd — path.join has no
  // special case for an absolute second argument the way path.resolve does. Uses
  // requireSafePath (the same PathAcceptance.AbsoluteInsideRoot pattern
  // cmdAuditAcknowledge's write-side counterpart already uses in audit.cts)
  // rather than a bare path.resolve: a plain path.resolve would also have made
  // an absolute summaryPath anywhere on the filesystem resolve and have its
  // content echoed back (this command reads and returns file content, unlike
  // cmdVerifyPathExists's exists-only check) — an orthogonal-review finding on
  // this same fix. requireSafePath keeps the acceptance criterion (an absolute
  // path within the project resolves correctly) while refusing one that
  // escapes cwd, and rejects relative `../` escapes the same way (pre-existing
  // in this function, closed as a direct consequence, not separately in scope).
  const fullPath = requirePlanningArtifactPath(resolveProjectContext(cwd), summaryPath, 'summary-extract target', PathAcceptance.AbsoluteInsideRoot).resolved;

  if (!fs.existsSync(fullPath)) {
    output({ error: 'File not found', path: summaryPath }, raw, undefined);
    return;
  }

  const content = fs.readFileSync(fullPath, 'utf-8');
  const fm = extractFrontmatter(content, fullPath) as Record<string, unknown>;

  // #5013: an unparseable frontmatter block (malformed YAML in the fence) is
  // NOT the same as an absent/empty one — extractFrontmatter marks it with
  // FRONTMATTER_UNPARSEABLE (mirrors state.cts's isUnparseableFrontmatter /
  // state-transition.cts's identical helper). Left unchecked, every field
  // below silently falls back to its empty default and this command exits 0,
  // so a milestone audit reading requirements_completed through it would
  // report "zero requirements completed" for a plan that completed several,
  // with nothing on stderr. Refuse instead, naming the file, the same way
  // cmdAuditAcknowledge (audit.cts) refuses on the write-side counterpart.
  if ((fm as unknown as Record<symbol, unknown>)[FRONTMATTER_UNPARSEABLE] === true) {
    error(
      `summary-extract: the frontmatter of "${summaryPath}" is not parseable YAML — fix the syntax error in the file (e.g. an unquoted ": " inside a block-sequence item) before re-running; every field would otherwise silently read as empty`,
      ERROR_REASON.SUMMARY_EXTRACT_UNPARSEABLE,
      { path: summaryPath }
    );
  }

  // Parse key-decisions into structured format
  const parseDecisions = (decisionsList: unknown) => {
    if (!decisionsList || !Array.isArray(decisionsList)) return [];
    return (decisionsList as string[]).map(d => {
      const colonIdx = d.indexOf(':');
      if (colonIdx > 0) {
        return {
          summary: d.substring(0, colonIdx).trim(),
          rationale: d.substring(colonIdx + 1).trim(),
        };
      }
      return { summary: d, rationale: null };
    });
  };

  const techStack = fm['tech-stack'] as { added?: string[] } | undefined;

  // Build full result
  const fullResult: Record<string, unknown> = {
    path: summaryPath,
    one_liner: fm['one-liner'] || extractOneLinerFromBody(content) || null,
    key_files: fm['key-files'] || [],
    tech_added: (techStack && techStack['added']) || [],
    patterns: fm['patterns-established'] || [],
    decisions: parseDecisions(fm['key-decisions']),
    // Tolerate both key forms: the template/reader use kebab `requirements-completed`,
    // but the tool's own JSON output and the milestone audit `--pick` use snake
    // `requirements_completed`. Reading both prevents a snake-keyed SUMMARY (the form the
    // tool emits) from being silently dropped to []. See #628.
    requirements_completed: fm['requirements-completed'] ?? fm['requirements_completed'] ?? [],
  };

  // If fields specified, filter to only those fields
  if (fields && fields.length > 0) {
    const filtered: Record<string, unknown> = { path: summaryPath };
    for (const field of fields) {
      if (fullResult[field] !== undefined) {
        filtered[field] = fullResult[field];
      }
    }
    output(filtered, raw, undefined);
    return;
  }

  output(fullResult, raw, undefined);
}

function _wsSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _wsParseRetryAfter(header: string | null | undefined): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Math.max(parseInt(trimmed, 10) * 1000, 0), 60000);
  }
  const asDate = Date.parse(trimmed);
  if (!isNaN(asDate)) {
    return Math.min(Math.max(asDate - Date.now(), 0), 60000);
  }
  return null;
}

function _wsRetryDelayMs(attempt: number): number {
  const base = 250;
  const cap = 2000;
  const exp = Math.min(base * Math.pow(2, attempt), cap);
  return exp + Math.floor(Math.random() * 100);
}

async function cmdWebsearch(query: string | undefined, options: WebsearchOptions, raw: boolean): Promise<void> {
  const apiKey = process.env['BRAVE_API_KEY'];

  if (!apiKey) {
    // No key = silent skip, agent falls back to built-in WebSearch
    output({ available: false, reason: 'BRAVE_API_KEY not set' }, raw, '');
    return;
  }

  if (!query) {
    output({ available: false, error: 'Query required' }, raw, '');
    return;
  }

  const params = new URLSearchParams({
    q: query,
    count: String(options.limit || 10),
    country: 'us',
    search_lang: 'en',
    text_decorations: 'false'
  });

  if (options.freshness) {
    params.set('freshness', options.freshness);
  }

  const rawTimeout = parseInt(process.env['GSD_WEBSEARCH_TIMEOUT_MS'] as string, 10);
  const timeoutMs = (Number.isInteger(rawTimeout) && rawTimeout > 0) ? rawTimeout : 10000;

  const MAX_RETRIES = 2;
  let attempt = 0;

  while (true) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
      let response: Response;
      try {
        response = await fetch(
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
          `https://api.search.brave.com/res/v1/web/search?${params}`,
          {
            headers: {
              'Accept': 'application/json',
              'X-Subscription-Token': apiKey
            },
            // never follow redirects: X-Subscription-Token must not leave api.search.brave.com (#5409)
            redirect: 'manual',
            signal: ac.signal
          }
        );
      } finally {
        clearTimeout(timer);
      }

      if (response.ok) {
        const data = await response.json() as { web?: { results?: Array<{ title: string; url: string; description: string; age?: string }> } };
        const results = (data.web?.results || []).map(r => ({
          title: r.title,
          url: r.url,
          description: r.description,
          age: r.age || null
        }));
        output({
          available: true,
          query,
          count: results.length,
          results
        }, raw, results.map(r => `${r.title}\n${r.url}\n${r.description}`).join('\n\n'));
        return;
      }

      const status = response.status;
      const isRetryable = status === 429 || status >= 500;

      if (!isRetryable) {
        // Non-retryable 4xx and every 3xx (redirect: 'manual' hands them back as-is, #5409) —
        // fail immediately, no attempts field. Keep 3xx out of isRetryable.
        response.body?.cancel().catch(() => {});
        output({ available: false, error: `API error: ${status}` }, raw, '');
        return;
      }

      // Retryable HTTP error
      attempt++;
      if (attempt > MAX_RETRIES) {
        output({ available: false, error: `API error: ${status}`, attempts: attempt }, raw, '');
        return;
      }

      let delay: number;
      if (status === 429) {
        const retryAfter = _wsParseRetryAfter(response.headers.get('retry-after'));
        delay = retryAfter !== null ? retryAfter : _wsRetryDelayMs(attempt - 1);
      } else {
        delay = _wsRetryDelayMs(attempt - 1);
      }
      await _wsSleep(delay);

    } catch (err) {
      attempt++;
      if (attempt > MAX_RETRIES) {
        output({ available: false, error: (err as Error).message, attempts: attempt }, raw, '');
        return;
      }
      await _wsSleep(_wsRetryDelayMs(attempt - 1));
    }
  }
}

function cmdProgressRender(ctx: ProjectContext, format: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdProgressRender');
  const phasesDir = planningPaths(ctx).phases;
  const milestone = getMilestoneInfo(ctx).value;
  const phaseIdConvention = resolvePhaseIdConvention(ctx);
  const milestoneDisplay = phaseIdConvention === 'bracket'
    ? renderBracketMilestoneDisplay(milestone?.version, loadConfig(ctx).project_code)
    : null;
  const milestoneVersion = milestoneDisplay ?? milestone?.version ?? null;

  const directoryContext = phaseDirectoryOptions(ctx);
  const phases: PhaseProgress[] = [];
  let totalPlans = 0;
  let totalSummaries = 0;
  let phaseScope: string | null = null;
  // #5118: carried out of the scan below and failed on after it.
  let statusError: ReturnType<typeof phaseStatus>['value']['statusError'];

  try {
    // #3185 (ADR-3180 Decision 1): the single owner applies the milestone
    // window AND the sentinel filter and returns dirs already sorted by
    // comparePhaseNum. This command previously read the phases directory
    // directly with neither, which is why `query progress` listed 999.*
    // backlog directories as current-milestone phases (#3167).
    const { value: dirs, scope } = listMilestonePhaseDirs(phasesDir, {
      ctx: ctx,
      phaseIdConvention,
    });
    phaseScope = scope;

    for (const dir of dirs) {
      let phaseNum: string;
      let phaseName: string;
      let displayId: string | undefined;
      if (phaseIdConvention === 'bracket') {
        try {
          const projection = bracketPhaseDirProjection(dir);
          phaseNum = projection.number;
          phaseName = projection.name;
          displayId = projection.display_id;
        } catch {
          // A malformed/tolerated directory must not suppress every later row.
          // It cannot receive a canonical display_id because parsePhaseId
          // rejected it, but the convention-aware token keeps it observable.
          const phaseToken = extractPhaseToken(dir, phaseIdConvention);
          phaseNum = phaseToken || dir;
          phaseName = recoverBracketPhaseName(dir, phaseToken);
        }
      } else {
        const custom = customPhaseQuery(dir, directoryContext);
        const owner = custom && customDirectoryOwner(dir, custom);
        const dm = dir.match(/^(\d+(?:\.\d+)*)-?(.*)/);
        phaseNum = owner ? owner.id : dm ? dm[1] : dir;
        phaseName = owner ? owner.slug.replace(/-/g, ' ') : dm && dm[2] ? dm[2].replace(/-/g, ' ') : '';
      }
      // #3183/#5060: canonical plan/summary counts and lifecycle status
      // (root+nested, superseded-excluded, canonical pairing) from the
      // single owner (Phase Status Module, ADR-5057).
      const ps = phaseStatus(path.join(phasesDir, dir), { convention: phaseIdConvention });
      statusError = firstStatusError(statusError, ps.value.statusError);
      const plans = ps.value.planCount;
      const summaries = ps.value.summaryCount;

      totalPlans += plans;
      totalSummaries += summaries;

      const status = toDisplayLabel(ps.value.status, { pendingWord: 'Pending' });

      phases.push({
        number: phaseNum,
        ...(displayId ? { display_id: displayId } : {}),
        name: phaseName,
        plans,
        summaries,
        status,
      });
    }
  } catch { /* intentionally empty */ }
  // #5118: a read-only aggregate over a refused report prints nothing.
  if (statusError) failOnVerificationStatusError(statusError);

  // #3217 (ADR-3180 §7.6 rule 4): `phaseScope` was already computed above
  // (Phase 3, #3222) but never consulted before rendering — a percentage was
  // rendered from counts the scope said were not answers (TRUNCATED /
  // UNSCOPED / UNREADABLE). Withhold the percentage itself (never `0` — a
  // real `0` under COMPLETE must still render, rule 2's territory) when the
  // scope is not COMPLETE. `phaseScope` stays `null` only if the try block
  // above threw before assigning it; treat that the same as non-COMPLETE.
  const percent: number | null = phaseScope === SCOPE.COMPLETE
    ? clampPercent(totalSummaries, totalPlans)
    : null;

  if (format === 'table') {
    // Render markdown table
    const bar = renderProgressBar(percent, 10);
    const percentSuffix = percent === null ? '' : ` (${percent}%)`;
    let out = `# ${milestoneVersion ?? ''} ${milestone?.name ?? ''}\n\n`;
    out += `**Progress:** [${bar}] ${totalSummaries}/${totalPlans} plans${percentSuffix}\n\n`;
    out += `| Phase | Name | Plans | Status |\n`;
    out += `|-------|------|-------|--------|\n`;
    for (const p of phases) {
      out += `| ${p.display_id ?? p.number} | ${p.name} | ${p.summaries}/${p.plans} | ${p.status} |\n`;
    }
    output({ rendered: out }, raw, out);
  } else if (format === 'bar') {
    const bar = renderProgressBar(percent, 20);
    const percentSuffix = percent === null ? '' : ` (${percent}%)`;
    const text = `[${bar}] ${totalSummaries}/${totalPlans} plans${percentSuffix}`;
    output({ bar: text, percent, completed: totalSummaries, total: totalPlans }, raw, text);
  } else {
    // JSON format
    output({
      milestone_version: milestoneVersion,
      milestone_name: milestone?.name ?? null,
      phases,
      total_plans: totalPlans,
      total_summaries: totalSummaries,
      percent,
      // #3185 (ADR-3180 Decision 2): the enumeration's scope, so a consumer
      // can tell a genuinely-empty milestone from one it could not scope.
      phase_scope: phaseScope,
    }, raw, undefined);
  }
}

/**
 * Match pending todos against a phase's goal/name/requirements.
 * Returns todos with relevance scores based on keyword, area, and file overlap.
 * Used by discuss-phase to surface relevant todos before scope-setting.
 */
function cmdTodoMatchPhase(ctx: ProjectContext, phase: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdTodoMatchPhase');
  const cwd = ctx.projectRoot;
  if (!phase) { error('phase required for todo match-phase'); }

  // #4256: root-scoped todos read — see cmdListTodos.
  const pendingDir = path.join(todosDir(ctx), 'pending');
  const todos: Array<{
    file: string;
    title: string;
    area: string;
    files: string[];
    body: string;
  }> = [];

  // Load pending todos
  try {
    const files = fs.readdirSync(pendingDir).filter(f => f.endsWith('.md'));
    for (const file of files) {
      const content = platformReadSync(path.join(pendingDir, file));
      if (content === null) continue;
      const titleMatch = content.match(/^title:\s*(.+)$/m);
      const areaMatch = content.match(/^area:\s*(.+)$/m);
      const filesMatch = content.match(/^files:\s*(.+)$/m);
      const body = content.replace(/^(title|area|files|created|priority):.*$/gm, '').trim();

      todos.push({
        file,
        title: titleMatch ? titleMatch[1].trim() : 'Untitled',
        area: areaMatch ? areaMatch[1].trim() : 'general',
        files: filesMatch ? filesMatch[1].trim().split(/[,\s]+/).filter(Boolean) : [],
        body: body.slice(0, 200), // first 200 chars for context
      });
    }
  } catch { /* intentionally empty */ }

  if (todos.length === 0) {
    output({ phase, matches: [], todo_count: 0 }, raw, undefined);
    return;
  }

  // Load phase goal/name from ROADMAP
  const phaseInfo = getRoadmapPhaseInternal(ctx, phase) as Record<string, unknown> | null;
  const phaseName = phaseInfo ? ((phaseInfo['phase_name'] as string) || '') : '';
  const phaseGoal = phaseInfo ? ((phaseInfo['goal'] as string) || '') : '';
  const phaseSection = phaseInfo ? ((phaseInfo['section'] as string) || '') : '';

  // Build keyword set from phase name + goal + section text
  const phaseText = `${phaseName} ${phaseGoal} ${phaseSection}`.toLowerCase();
  const stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'will', 'are', 'was', 'has', 'have', 'been', 'not', 'but', 'all', 'can', 'into', 'each', 'when', 'any', 'use', 'new']);
  const phaseKeywords = new Set(
    phaseText.split(/[\s\-_/.,;:()\[\]{}|]+/)
      .map(w => w.replace(/[^a-z0-9]/g, ''))
      .filter(w => w.length > 2 && !stopWords.has(w))
  );

  // Find phase directory to get expected file paths
  const phaseInfoDisk = findPhaseInternal(ctx, phase, undefined, phaseDirectoryOptions(ctx)) as Record<string, unknown> | null;
  const phasePlans: string[] = [];
  if (phaseInfoDisk && phaseInfoDisk['found']) {
    try {
      const phaseDir = path.join(cwd, phaseInfoDisk['directory'] as string);
      // #3183: canonical plan set (root+nested, superseded-excluded) from the
      // single owner, rather than a root-only hand-rolled readdirSync filter.
      const planFiles = scanPhasePlans(phaseDir).planFiles;
      for (const pf of planFiles) {
        const planContent = platformReadSync(path.join(phaseDir, pf));
        if (planContent === null) continue;
        const fmFiles = planContent.match(/files_modified:\s*\[([^\]]{0,8000})\]/);
        if (fmFiles) {
          phasePlans.push(...fmFiles[1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean));
        }
      }
    } catch { /* intentionally empty */ }
  }

  // Score each todo for relevance
  const matches: Array<{
    file: string;
    title: string;
    area: string;
    score: number;
    reasons: string[];
  }> = [];
  for (const todo of todos) {
    let score = 0;
    const reasons: string[] = [];

    // Keyword match: todo title/body terms in phase text
    const todoWords = `${todo.title} ${todo.body}`.toLowerCase()
      .split(/[\s\-_/.,;:()\[\]{}|]+/)
      .map(w => w.replace(/[^a-z0-9]/g, ''))
      .filter(w => w.length > 2 && !stopWords.has(w));

    const matchedKeywords = todoWords.filter(w => phaseKeywords.has(w));
    if (matchedKeywords.length > 0) {
      score += Math.min(matchedKeywords.length * 0.2, 0.6);
      reasons.push(`keywords: ${[...new Set(matchedKeywords)].slice(0, 5).join(', ')}`);
    }

    // Area match: todo area appears in phase text
    if (todo.area !== 'general' && phaseText.includes(todo.area.toLowerCase())) {
      score += 0.3;
      reasons.push(`area: ${todo.area}`);
    }

    // File match: todo files overlap with phase plan files
    if (todo.files.length > 0 && phasePlans.length > 0) {
      const fileOverlap = todo.files.filter(f =>
        phasePlans.some(pf => pf.includes(f) || f.includes(pf))
      );
      if (fileOverlap.length > 0) {
        score += 0.4;
        reasons.push(`files: ${fileOverlap.slice(0, 3).join(', ')}`);
      }
    }

    if (score > 0) {
      matches.push({
        file: todo.file,
        title: todo.title,
        area: todo.area,
        score: Math.round(score * 100) / 100,
        reasons,
      });
    }
  }

  // Sort by score descending
  matches.sort((a, b) => b.score - a.score);

  output({ phase, matches, todo_count: todos.length }, raw, undefined);
}

// #4096: upsert completion keys INSIDE the leading frontmatter block. Never a
// bare prefix line above the opening `---` (that displaces the fence to line 2
// and breaks every fence-locating reader). A file with no well-formed block
// (absent, or an unterminated opening fence) gains a complete block. The block is
// the one the one fence owner (`locateFrontmatterFence`) finds, so this writer and
// every todo reader agree on where it is.
function upsertTodoCompletionFields(content: string, today: string): string {
  const fields = [`completed: ${today}`, 'status: completed'];

  const fence = locateFrontmatterFence(content);
  if (!fence?.closed) {
    // No parseable frontmatter: wrap the whole content in a complete block
    // rather than prefixing bare keys (#4096 fix 2). A leading BOM (#2977) stays
    // the document's first character, ahead of the new fence.
    const bom = content.charCodeAt(0) === 0xFEFF ? content.slice(0, 1) : '';
    return `${bom}---\n${fields.join('\n')}\n---\n\n${content.slice(bom.length)}`;
  }

  // The block's lines, split on a bare '\n' so a CRLF line keeps its '\r' — and a
  // written field line carries one too, so a CRLF block never gains LF-only lines.
  const inner = content.slice(fence.openEnd, fence.closingStart);
  const block = inner === '' ? [] : inner.slice(0, -1).split('\n');
  const cr = fence.eol === '\r\n' ? '\r' : '';
  for (const field of fields) {
    const key = `${field.slice(0, field.indexOf(':'))}:`;
    const idx = block.findIndex(l => l.startsWith(key));
    if (idx === -1) {
      block.push(field + cr);
    } else {
      block[idx] = field + cr;
    }
  }
  return `${content.slice(0, fence.openEnd)}${block.join('\n')}\n${content.slice(fence.closingStart)}`;
}

interface TodoCompleteOptions {
  dryRun?: boolean;
}

function cmdTodoComplete(ctx: ProjectContext, filename: string | undefined, options: TodoCompleteOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdTodoComplete');
  const cwd = ctx.projectRoot;
  if (!filename) {
    error('filename required for todo complete');
  }

  // #4256: root-scoped todos read/write — see cmdListTodos. The pending and
  // completed halves of the move must resolve from the SAME root or the
  // completion would strand files where no reader looks.
  const todosRoot = todosDir(ctx);
  const pendingDir = path.join(todosRoot, 'pending');
  const completedDir = path.join(todosRoot, 'completed');

  // #4652: containment against todosRoot only rejects paths that leave the
  // root — it cannot express "a todo name is a basename, not a path" (see
  // #4327). `../sibling.md`, `a/../../b.md`, and `sub/name.md` all resolve
  // to a location inside todosRoot (or inside pending/) and would pass
  // containment, yet none of them is a bare filename. Reject on basename
  // shape FIRST, before any path is even joined — same predicate shape as
  // findPhaseArtifact in gate-predicate.cts. Checking both `/` and
  // `\` explicitly (not just path.basename) matters on POSIX, where a
  // literal backslash is just an ordinary filename character to
  // path.basename but not to path.win32.basename or to the user's intent.
  const rawFilename = filename;
  if (
    rawFilename === '.' ||
    rawFilename === '..' ||
    rawFilename.includes('\0') ||
    rawFilename.includes('/') ||
    rawFilename.includes('\\') ||
    path.basename(rawFilename) !== rawFilename ||
    path.win32.basename(rawFilename) !== rawFilename
  ) {
    error(`todo name must be a plain filename inside the pending directory, not a path: ${rawFilename}`, ERROR_REASON.USAGE);
  }

  const sourcePath = path.join(pendingDir, filename);
  const targetPath = path.join(completedDir, filename);

  const sourceContained = tryWithinRoot(sourcePath, todosRoot, PathAcceptance.AbsoluteInsideRoot);
  if (sourceContained === null) {
    error(`todo file escapes its allowed directory: ${filename}`, ERROR_REASON.USAGE);
  }
  const targetContained = tryWithinRoot(targetPath, todosRoot, PathAcceptance.AbsoluteInsideRoot);
  if (targetContained === null) {
    error(`todo file escapes its allowed directory: ${filename}`, ERROR_REASON.USAGE);
  }

  const resolvedSource = sourceContained;
  const resolvedTarget = targetContained;

  if (!fs.existsSync(resolvedSource)) {
    error(`Todo not found: ${filename}`);
  }

  // #4652: a name that IS a bare basename can still resolve to something that
  // is not a regular file — a directory, symlink-to-directory, FIFO or socket
  // sitting in pending/ under an ordinary-looking name. `.` and `..` no longer
  // reach here (the basename guard above rejects them first), so this is not
  // about traversal; it stops fs.readFileSync from throwing an uncaught EISDIR
  // with an absolute-path stack trace where every sibling case gives a clean
  // USAGE rejection.
  if (!fs.statSync(resolvedSource).isFile()) {
    error(`todo name is not a file: ${filename}`, ERROR_REASON.USAGE);
  }

  const content = fs.readFileSync(resolvedSource, 'utf-8');
  const today = realClock.localToday();

  // #4096: --dry-run mirrors `milestone complete --dry-run` (#2118) — every
  // existence check above still runs, nothing below mutates, and the payload
  // is preview-shaped (`dry_run`/`would_*`), never `completed: true`.
  if (options.dryRun) {
    output({
      dry_run: true,
      would_complete: true,
      file: filename,
      date: today,
      would_move: {
        source: path.relative(cwd, resolvedSource).split(path.sep).join('/'),
        target: path.relative(cwd, resolvedTarget).split(path.sep).join('/'),
      },
      would_set: { completed: today, status: 'completed' },
    }, raw);
    return;
  }

  // Ensure completed directory exists (only on the real run — a dry run
  // creates nothing).
  platformEnsureDir(completedDir);

  const completedContent = upsertTodoCompletionFields(content, today);

  platformWriteSync(resolvedTarget, completedContent);
  fs.unlinkSync(resolvedSource);

  output({ completed: true, file: filename, date: today }, raw, 'completed');
}

function cmdScaffold(ctx: ProjectContext, type: string, options: ScaffoldOptions, raw: boolean): void {
  requireProjectContext(ctx, 'cmdScaffold');
  const cwd = ctx.projectRoot;
  const { phase, name } = options;
  const padded = phase ? normalizePhaseName(phase) : '00';
  const today = realClock.localToday();

  // Find phase directory
  let phaseInfo: Record<string, unknown> | null = null;
  if (phase && type !== 'phase-dir') {
    phaseInfo = findPhaseInternal(ctx, phase, undefined, phaseDirectoryOptions(ctx)) as Record<string, unknown> | null;
  }
  const phaseDir = phaseInfo ? path.join(cwd, phaseInfo['directory'] as string) : null;

  if (phase && !phaseDir && type !== 'phase-dir') {
    error(`Phase ${phase} directory not found`);
  }

  let filePath: string, content: string;

  switch (type) {
    case 'context': {
      filePath = path.join(phaseDir as string, `${padded}-CONTEXT.md`);
      content = `---\nphase: "${padded}"\nname: "${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'}"\ncreated: ${today}\n---\n\n# Phase ${phase}: ${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'} — Context\n\n## Decisions\n\n_Decisions will be captured during ${String(formatGsdSlash('discuss-phase', resolveRuntime(cwd)))} ${phase}_\n\n## Discretion Areas\n\n_Areas where the executor can use judgment_\n\n## Deferred Ideas\n\n_Ideas to consider later_\n`;
      break;
    }
    case 'uat': {
      filePath = path.join(phaseDir as string, `${padded}-UAT.md`);
      content = `---\nphase: "${padded}"\nname: "${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'}"\ncreated: ${today}\nstatus: pending\n---\n\n# Phase ${phase}: ${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'} — User Acceptance Testing\n\n## Test Results\n\n| # | Test | Status | Notes |\n|---|------|--------|-------|\n\n## Summary\n\n_Pending UAT_\n`;
      break;
    }
    case 'verification': {
      filePath = path.join(phaseDir as string, `${padded}-VERIFICATION.md`);
      // No verdict exists until the verifier runs; an absent status reads as missing.
      content = `---\nphase: "${padded}"\nname: "${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'}"\ncreated: ${today}\n---\n\n# Phase ${phase}: ${name || (phaseInfo?.['phase_name'] as string | undefined) || 'Unnamed'} — Verification\n\n## Goal-Backward Verification\n\n**Phase Goal:** [From ROADMAP.md]\n\n## Checks\n\n| # | Requirement | Status | Evidence |\n|---|------------|--------|----------|\n\n## Result\n\n_Pending verification_\n`;
      break;
    }
    case 'phase-dir': {
      if (!phase || !name) {
        error('phase and name required for phase-dir scaffold');
      }
      const slug = generateSlugInternal(name);
      // #3287: apply project_code prefix to stay consistent with phase.add/phase.insert
      const scaffoldConfig = phaseDirectoryOptions(ctx, undefined, '');
      const roadmapPath = path.join(planningDir(ctx), 'ROADMAP.md');
      const roadmap = scaffoldConfig.phaseNaming === 'custom' && fs.existsSync(roadmapPath)
        ? fs.readFileSync(roadmapPath, 'utf8') : '';
      const [{dirPath}] = phaseLocatorMod.createPhaseDirectories(ctx, [{
        id: phase, slug: slug || '',
        directoryId: scaffoldConfig.phaseNaming === 'custom' && isCustomPhaseId(phase) ? phase : padded,
      }], {...scaffoldConfig, roadmap}, options.gitkeep === true);
      output({ created: true, directory: toPosixPath(path.relative(cwd, dirPath)), path: dirPath }, raw, dirPath);
      return;
    }
    default:
      error(`Unknown scaffold type: ${type}. Available: context, uat, verification, phase-dir`);
      // unreachable — error() calls process.exit
      return;
  }

  if (fs.existsSync(filePath)) {
    output({ created: false, reason: 'already_exists', path: filePath }, raw, 'exists');
    return;
  }

  platformWriteSync(filePath, content);
  const relPath = toPosixPath(path.relative(cwd, filePath));
  output({ created: true, path: relPath }, raw, relPath);
}

function cmdStats(ctx: ProjectContext, format: string | undefined, raw: boolean): void {
  requireProjectContext(ctx, 'cmdStats');
  // ADR-4908 §3: `.planning` reads resolve against projectRoot; the commit-history git calls run in worktreeRoot.
  const gitCwd = ctx.worktreeRoot;
  const phasesDir = planningPaths(ctx).phases;
  const roadmapPath = planningPaths(ctx).roadmap;
  const reqPath = planningPaths(ctx).requirements;
  const statePath = planningPaths(ctx).state;
  const milestone = getMilestoneInfo(ctx).value;
  const phaseIdConvention = resolvePhaseIdConvention(ctx);
  const milestoneDisplay = phaseIdConvention === 'bracket'
    ? renderBracketMilestoneDisplay(milestone?.version, loadConfig(ctx).project_code)
    : null;
  const milestoneVersion = milestoneDisplay ?? milestone?.version ?? null;

  // Phase & plan stats (reuse progress pattern)
  // #5060: `phaseStatus` here is the internal PHASE_STATUS ladder value, never
  // a display label — the output projection below is the only place a label
  // is produced (toDisplayLabel).
  const phasesByNumber = new Map<string, {
    number: string;
    display_id?: string;
    name: string;
    plans: number;
    summaries: number;
    phaseStatus: PhaseStatus;
  }>();
  let totalPlans = 0;
  let totalSummaries = 0;
  let phaseScope: string | null = null;

  try {
    const roadmapRaw = platformReadSync(roadmapPath);
    if (roadmapRaw === null) throw new Error('roadmap missing');
    const roadmapContent = extractCurrentMilestone(roadmapRaw, ctx);
    // Matches both plain numeric (Phase 1:) and milestone-prefixed (Phase 2-01:) headings.
    // Also tolerates optional [bracket-token] scope prefix on phase headings.
    // #1729: `(?:\s*\([^)\n]{0,200}\))?` tolerates a pre-colon ( ) tag (literal mirror of OPTIONAL_PHASE_TAG_SOURCE).
    // #3569: the id capture is the canonical #3036 shape (digit REQUIRED — incl.
    // letter-prefixed B7, decimals, milestone 2-01), the same group roadmap.cts's
    // collectAnalyzePhases uses. The former `([\w][\w.-]*)` matched ANY word, so
    // prose mentioning `### Phase N:` inside an inline code span produced a phantom
    // Not-Started row and made phases_total disagree with roadmap analyze.
    // phase-id-owner: uses the [.-] (dot-or-dash) separator variant, not the canonical dot-only token; a swap to PHASE_NUMBER_TOKEN_SOURCE would drop hyphenated phase-id matches.
    const capturesBracketId = phaseIdConvention === 'bracket';
    const headingPrefix = phaseHeadingPrefixSrcFor(
      PHASE_HEADING_BASELINE.ANY_BRACKET,
      phaseIdConvention,
      capturesBracketId,
    );
    // phase-id-owner: this preserves cmdStats's shipped dot-or-dash heading
    // token variant; PHASE_NUMBER_TOKEN_SOURCE is dot-only and would drop M-NN.
    const headingPattern = new RegExp(
      // phase-id-owner: cmdStats's shipped [.-] token variant; the canonical token is dot-only.
      `#{2,4}\\s*${headingPrefix}([A-Za-z]?\\d+[A-Z]?(?:[.-]\\d+)*)(?:\\s*\\([^)\\n]{0,200}\\))?\\s*:\\s*([^\\n]+)`,
      'gi',
    );
    let match: RegExpExecArray | null;
    while ((match = headingPattern.exec(roadmapContent)) !== null) {
      const bracketId = capturesBracketId ? match[1] : undefined;
      const phaseToken = capturesBracketId ? match[2] : match[1];
      const phaseName = capturesBracketId ? match[3] : match[2];
      // #3185: the heading seed carried no sentinel filter, so a
      // `### Phase 999.1:` backlog heading produced a stats row even with no
      // directory on disk. Uses the canonical predicate (phase-id.cts), not a
      // local literal — the rule had five copies and three regex variants
      // before this phase, disagreeing about Phase 0.
      const sentinelId = bracketId ? `${bracketId}-${phaseToken}` : phaseToken;
      if (capturesBracketId
        ? isSentinelPhaseId(sentinelId, phaseIdConvention)
        : isSentinelPhaseId(sentinelId)) continue;
      const key = normalizePhaseName(phaseToken);
      let displayId: string | undefined;
      if (bracketId) {
        try {
          displayId = renderPhaseId(parsePhaseId(`${bracketId}-${phaseToken}`));
        } catch {
          // Read tolerance can admit a non-canonical heading spelling; keep
          // the stats row but do not invent a canonical identity for it.
        }
      }
      phasesByNumber.set(key, {
        number: key,
        ...(displayId ? { display_id: displayId } : {}),
        name: stripInsertedMarker(phaseName),
        plans: 0,
        summaries: 0,
        phaseStatus: PHASE_STATUS.NOT_STARTED,
      });
    }
  } catch { /* intentionally empty */ }

  // #5118: the first phase whose verification report `status` is outside the
  // closed set — carried out of the scan below and failed on after it.
  let statusError: ReturnType<typeof phaseStatus>['value']['statusError'];
  try {
    // #3185 (ADR-3180 Decision 1): route through the single owner. This
    // previously applied the milestone window but NOT a directory-level
    // sentinel filter — and getMilestonePhaseFilter degrades to a pass-all
    // predicate when its heading set is empty, at which point every directory
    // on disk passed, backlog included (#3167).
    const { value: dirs, scope } = listMilestonePhaseDirs(phasesDir, {
      ctx,
      phaseIdConvention,
    });
    phaseScope = scope;

    for (const dir of dirs) {
      let phaseNum: string;
      let phaseName: string;
      let displayId: string | undefined;
      if (phaseIdConvention === 'bracket') {
        try {
          const projection = bracketPhaseDirProjection(dir);
          phaseNum = projection.number;
          phaseName = projection.name;
          displayId = projection.display_id;
        } catch {
          const phaseToken = extractPhaseToken(dir, phaseIdConvention);
          phaseNum = phaseToken || dir;
          phaseName = recoverBracketPhaseName(dir, phaseToken);
        }
      } else {
        // Use extractPhaseToken to correctly parse M-NN-style and code-prefixed dir names.
        const phaseToken = extractPhaseToken(dir) as string | null;
        phaseNum = phaseToken || dir;
        // phaseName is everything after the token (strip leading '-')
        const afterToken = dir.slice(phaseToken ? phaseToken.length : 0).replace(/^-/, '');
        phaseName = afterToken ? afterToken.replace(/-/g, ' ') : '';
      }
      // #3183/#5060: canonical plan/summary counts and lifecycle status
      // (root+nested, superseded-excluded, canonical pairing) from the
      // single owner (Phase Status Module, ADR-5057).
      const ps = phaseStatus(path.join(phasesDir, dir), { convention: phaseIdConvention });
      statusError = firstStatusError(statusError, ps.value.statusError);
      const plans = ps.value.planCount;
      const summaries = ps.value.summaryCount;

      totalPlans += plans;
      totalSummaries += summaries;

      const normalizedNum = normalizePhaseName(phaseNum);
      const existing = phasesByNumber.get(normalizedNum);
      phasesByNumber.set(normalizedNum, {
        number: normalizedNum,
        ...(existing?.display_id || displayId
          ? { display_id: existing?.display_id || displayId }
          : {}),
        name: existing?.name || phaseName,
        plans: (existing?.plans || 0) + plans,
        summaries: (existing?.summaries || 0) + summaries,
        // #2408: fold colliding statuses by precedence rather than overwriting
        // last-write-wins. fs.readdirSync order is non-deterministic across
        // platforms, so a naive overwrite can report a Complete phase as Not
        // Started (or vice versa) depending on read order. The fold picks the
        // furthest-along status, matching what an operator expects.
        phaseStatus: existing ? foldPhaseStatuses(existing.phaseStatus, ps.value.status) : ps.value.status,
      });
    }
  } catch { /* intentionally empty */ }
  // #5118: a read-only aggregate over a refused report prints nothing.
  if (statusError) failOnVerificationStatusError(statusError);

  const internalPhases = [...phasesByNumber.values()].sort((a, b) => comparePhaseNum(a.number, b.number));
  const completedPhases = internalPhases.filter(p => p.phaseStatus === PHASE_STATUS.COMPLETE).length;
  // #5060: project the internal PHASE_STATUS ladder to the display label at
  // the output boundary only — the internal `phaseStatus` field is never emitted.
  const phases = internalPhases.map(p => ({
    number: p.number,
    ...(p.display_id ? { display_id: p.display_id } : {}),
    name: p.name,
    plans: p.plans,
    summaries: p.summaries,
    status: toDisplayLabel(p.phaseStatus, { pendingWord: 'Not Started' }),
  }));
  // #3217 (ADR-3180 §7.6 rule 4): both percentages here are derived from the
  // same `phaseScope`-carrying directory enumeration above (Phase 3, #3222) —
  // withhold both when that scope is not COMPLETE, same rationale as
  // cmdProgressRender above. A real `0` under COMPLETE still renders.
  const planPercent: number | null = phaseScope === SCOPE.COMPLETE ? clampPercent(totalSummaries, totalPlans) : null;
  const percent: number | null = phaseScope === SCOPE.COMPLETE ? clampPercent(completedPhases, phases.length) : null;

  // Requirements stats
  let requirementsTotal = 0;
  let requirementsComplete = 0;
  const reqContent = platformReadSync(reqPath);
  if (reqContent !== null) {
    const checked = reqContent.match(/^- \[x\] \*\*/gm);
    const unchecked = reqContent.match(/^- \[ \] \*\*/gm);
    requirementsComplete = checked ? checked.length : 0;
    requirementsTotal = requirementsComplete + (unchecked ? unchecked.length : 0);
  }

  // Last activity from STATE.md
  let lastActivity: string | null = null;
  const stateContent = platformReadSync(statePath);
  if (stateContent !== null) {
    // The frontmatter value, else the body field as the sync reads it: at the
    // start of a line and outside fences, never a mention inside other text.
    const fm = extractFrontmatter(stateContent, statePath) as Record<string, unknown>;
    const body = maskFencedLines(stripFrontmatter(stateContent));
    lastActivity = stateFieldValue(fm, body, 'last_activity', 'Last Activity').value || null;
  }

  // Git stats
  let gitCommits = 0;
  let gitFirstCommitDate: string | null = null;
  const commitCount = execGit(['rev-list', '--count', 'HEAD'], { cwd: gitCwd });
  if (commitCount.exitCode === 0) {
    gitCommits = parseInt(commitCount.stdout, 10) || 0;
  }
  const rootHash = execGit(['rev-list', '--max-parents=0', 'HEAD'], { cwd: gitCwd });
  if (rootHash.exitCode === 0 && rootHash.stdout) {
    const firstCommit = rootHash.stdout.split('\n')[0].trim();
    const firstDate = execGit(['show', '-s', '--format=%as', firstCommit], { cwd: gitCwd });
    if (firstDate.exitCode === 0) {
      gitFirstCommitDate = firstDate.stdout || null;
    }
  }

  const result = {
    milestone_version: milestoneVersion,
    milestone_name: milestone?.name ?? null,
    phases,
    phases_completed: completedPhases,
    phases_total: phases.length,
    total_plans: totalPlans,
    total_summaries: totalSummaries,
    percent,
    plan_percent: planPercent,
    requirements_total: requirementsTotal,
    requirements_complete: requirementsComplete,
    git_commits: gitCommits,
    git_first_commit_date: gitFirstCommitDate,
    last_activity: lastActivity,
    // #3185 (ADR-3180 Decision 2): the enumeration's scope, so a consumer
    // can tell a genuinely-empty milestone from one it could not scope.
    phase_scope: phaseScope,
  };

  if (format === 'table') {
    const bar = renderProgressBar(percent, 10);
    let out = `# ${milestoneVersion ?? ''} ${milestone?.name ?? ''} — Statistics\n\n`;
    const percentSuffix = percent === null ? '' : ` (${percent}%)`;
    out += `**Progress:** [${bar}] ${completedPhases}/${phases.length} phases${percentSuffix}\n`;
    if (totalPlans > 0 && planPercent !== null) {
      out += `**Plans:** ${totalSummaries}/${totalPlans} complete (${planPercent}%)\n`;
    }
    out += `**Phases:** ${completedPhases}/${phases.length} complete\n`;
    if (requirementsTotal > 0) {
      out += `**Requirements:** ${requirementsComplete}/${requirementsTotal} complete\n`;
    }
    out += '\n';
    out += `| Phase | Name | Plans | Completed | Status |\n`;
    out += `|-------|------|-------|-----------|--------|\n`;
    for (const p of phases) {
      out += `| ${p.display_id ?? p.number} | ${p.name} | ${p.plans} | ${p.summaries} | ${p.status} |\n`;
    }
    if (gitCommits > 0) {
      out += `\n**Git:** ${gitCommits} commits`;
      if (gitFirstCommitDate) out += ` (since ${gitFirstCommitDate})`;
      out += '\n';
    }
    if (lastActivity) out += `**Last activity:** ${lastActivity}\n`;
    output({ rendered: out }, raw, out);
  } else {
    output(result, raw, undefined);
  }
}

/**
 * Check whether a commit should be allowed based on the `commit_docs`
 * precedence chain, INCLUDING any `phase_commit_docs.<phase-id>` override
 * (#3587/#3601). Rejects commits that stage `.planning/` files when the
 * resolved policy is false. Intended for use as a pre-commit hook guard —
 * see `commit-docs-guard enable` above.
 *
 * The phase is derived from the STAGED `.planning/` paths via the single-
 * owner `detectPhaseNumberFromFiles` (the same helper `cmdCommit` uses), and
 * the policy itself is resolved via the single-owner `resolveCommitDocsPolicy`
 * (also shared with `cmdCommit`) — this function never re-derives phase
 * detection or precedence, so it cannot diverge from `cmdCommit`'s decision
 * for the same staged tree (#3588 Part 1: this guard was previously
 * phase-blind, reading only project-level `commit_docs` and directly
 * contradicting `gsd-tools query commit`'s phase-aware resolution).
 *
 * Staged paths are read via `git diff --cached --name-only -z`, NUL-
 * delimited, rather than the LF-delimited default. Without `-z`, git
 * C-style-quotes (wraps in double quotes, octal-escapes) any path containing
 * a non-ASCII byte, a space-adjacent special character, or a literal quote —
 * `.planning/café.md` is reported as `".planning/caf\303\251.md"`, which
 * does not start with `.planning/`, so the old LF-based filter silently
 * missed it and allowed the commit (#3588 F2: a false negative in the harm
 * direction this guard exists to prevent). `-z` disables that quoting
 * entirely and NUL-terminates each path instead, so every staged path is
 * read as literal, unquoted bytes and no unquoting logic is needed.
 */
function cmdCheckCommit(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdCheckCommit');
  // ADR-4908 §3: the staged-files probe runs git in worktreeRoot; config and the ignore check read the project.
  const cwd = ctx.worktreeRoot;
  const config = loadConfig(ctx);

  // #5548: execGit scrubs the repo-location vars, but inside the pre-commit hook git sets them
  // (GIT_DIR/GIT_WORK_TREE of an explicit --git-dir commit, GIT_INDEX_FILE of a `-a` / `<path>`
  // commit) to name the repo being committed: hand them back or the guard finds no repo and allows.
  const hookEnv: Record<string, string> = {};
  for (const k of GIT_LOCATION_ENV_VARS) if (process.env[k] !== undefined) hookEnv[k] = process.env[k]!;
  const stagedResult = execGit(['diff', '--cached', '--name-only', '-z'], { cwd, env: hookEnv });
  if (stagedResult.exitCode === 0) {
    const files = stagedResult.stdout.split('\0').filter(Boolean);
    const planningFiles = files.filter(f => f.startsWith('.planning/'));

    if (planningFiles.length > 0) {
      const policy = resolveCommitDocsPolicy(
        config,
        detectPhaseNumberFromFiles(planningFiles),
        () => isGitIgnored(ctx, '.planning', hookEnv),
      );
      if (!policy.resolved) {
        error(
          `commit_docs is false but ${planningFiles.length} .planning/ file(s) are staged:\n` +
          planningFiles.map(f => `  ${f}`).join('\n') +
          `\n\nTo unstage: git reset HEAD ${planningFiles.join(' ')}`
        );
        return;
      }
      output(
        { allowed: true, reason: policy.source === 'phase' ? 'phase_commit_docs_true' : 'commit_docs_enabled' },
        raw,
        'allowed',
      );
      return;
    }
  }
  // exitCode !== 0 (no staged files / not a git repo) or no .planning/ files staged — allow

  output({ allowed: true, reason: 'no_planning_files_staged' }, raw, 'allowed');
}

// ─── commit-docs-guard: opt-in pre-commit hook (#3588) ─────────────────────

/**
 * Stable sentinel line identifying a `.git/hooks/pre-commit` file as ours.
 * Detection is by PRESENCE of this line, not byte-equality (design "Identifying
 * 'our' hook") — a user who appends a line to a GSD-written hook must not make
 * it unrecognizable, and a hook lacking this line must never be overwritten or
 * deleted by `commit-docs-guard enable`/`disable`.
 */
const COMMIT_DOCS_GUARD_MARKER = '# gsd-core:commit-docs-guard';

/**
 * Build the literal `.git/hooks/pre-commit` content `commit-docs-guard enable`
 * writes. Git runs the hook, so no PATH hook of a session supplies `gsd_run`:
 * the hook names the launcher beside these tools by its full path (ADR-7874 D7).
 *
 * LF-only (#3588 A2): the lines are joined with `\n`; platformWriteSync
 * additionally normalizes CRLF→LF on write, so a CRLF shebang — which is not
 * executable under Git Bash — cannot reach disk.
 */
function buildCommitDocsGuardHookScript(): string {
  const launcher = toPosixPath(path.join(__dirname, '..', 'gsd_run'));
  const lines = [
    '#!/usr/bin/env bash',
    COMMIT_DOCS_GUARD_MARKER,
    '# Refuses a commit that stages .planning/ files when `commit_docs` resolves',
    '# false (honoring any per-phase override). Installed by',
    '# `gsd_exec commit-docs-guard enable`; remove with',
    '# `gsd_exec commit-docs-guard disable`. See',
    '# docs/how-to/keep-planning-docs-private.md.',
    'set -euo pipefail',
    '',
    `GSD_RUN='${launcher.replace(/'/g, `'\\''`)}'`,
    '[ -f "$GSD_RUN" ] || { echo "ERROR: no GSD launcher at $GSD_RUN. Run \'gsd_exec commit-docs-guard enable\' again, or \'disable\'." >&2; exit 1; }',
    '',
    'sh "$GSD_RUN" check-commit --raw',
  ];
  return lines.join('\n') + '\n';
}

interface HooksDirResolution {
  ok: boolean;
  dir?: string;
  reason?: string;
}

/**
 * #3886: resolve where a killed `git commit` would leave its stale
 * index.lock — via `git rev-parse --git-path index.lock`, never a literal
 * `.git/index.lock` join (#3588 row 8's class: a linked worktree's `.git` is
 * a FILE pointing at `<gitdir>/worktrees/<name>/`, so the literal path
 * cannot exist there while the real lock blocks the next commit). Best
 * effort: any resolution failure falls back to the literal join, and the
 * message already hedges with "may remain".
 */
function resolveIndexLockPath(cwd: string): string {
  const result = execGit(['rev-parse', '--git-path', 'index.lock'], { cwd });
  if (result.exitCode !== 0) return path.join(cwd, '.git', 'index.lock');
  const raw = result.stdout.trim();
  return raw ? (path.isAbsolute(raw) ? raw : path.join(cwd, raw)) : path.join(cwd, '.git', 'index.lock');
}

/** #3886: the timeout head shared by all three commit sites; pr-subrepo passes `repo` to keep its `after Ns in <repo> (` wording. */
function commitTimeoutHead(cwd: string, timeoutMs: number, repo?: string): string {
  return (
    `git commit timed out after ${timeoutMs / 1000}s${repo ? ` in ${repo}` : ''} (killed mid-hook; a stale lock may remain at ` +
    `${resolveIndexLockPath(cwd)} — remove it if no git process is running)`
  );
}

/** #3886: the head plus the killed hook's partial output (cmdCommit and commit-to-subrepo). */
function commitTimeoutMessage(cwd: string, timeoutMs: number, stderr: string, stdout: string): string {
  return `${commitTimeoutHead(cwd, timeoutMs)}. Partial stderr: ${stderr || stdout || '(none)'}`;
}

/**
 * Resolve the real git hooks directory for `cwd` via `git rev-parse
 * --git-path hooks` — never a literal `.git/hooks` join (#3588 row 8: a
 * linked worktree or submodule's `.git` is a FILE pointing elsewhere, and
 * this is the one git-native call that already resolves that correctly).
 */
function resolveCommitDocsGuardHooksDir(cwd: string): HooksDirResolution {
  const gitDirResult = execGit(['rev-parse', '--git-dir'], { cwd });
  if (gitDirResult.exitCode !== 0) {
    return { ok: false, reason: 'not_a_git_repo' };
  }
  // Read whole: a `core.hooksPath` may end in white space (#7888).
  const hooksDirRaw = wholeGitPath((args) => execGit(args, { cwd }), '--git-path', 'hooks');
  if (hooksDirRaw === null) {
    return { ok: false, reason: 'not_a_git_repo' };
  }
  const hooksDir = path.isAbsolute(hooksDirRaw) ? hooksDirRaw : path.join(cwd, hooksDirRaw);
  return { ok: true, dir: hooksDir };
}

/** Marker presence, not byte-equality (#3588 row B10). */
function isCommitDocsGuardHook(content: string): boolean {
  return content.includes(COMMIT_DOCS_GUARD_MARKER);
}

/**
 * `gsd-tools commit-docs-guard enable` — write `.git/hooks/pre-commit`.
 * Behavior table (40-design.md rows 1-3, 8-9): refuses to clobber a foreign
 * hook, refuses when `core.hooksPath` would make our own write inert, and is
 * idempotent when already enabled.
 */
function cmdCommitDocsGuardEnable(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdCommitDocsGuardEnable');
  // ADR-4908 §3: git resolves the shared hooks directory itself, from the checkout it runs in.
  const cwd = ctx.worktreeRoot;
  const hooksDir = resolveCommitDocsGuardHooksDir(cwd);
  if (!hooksDir.ok || !hooksDir.dir) {
    error('not a git repository (or any of the parent directories)', ERROR_REASON.COMMIT_DOCS_GUARD_NOT_A_REPO);
    return;
  }

  // core.hooksPath already set: our .git/hooks/pre-commit would be inert —
  // git would never invoke it. Silently writing an ignored file is worse
  // than refusing (design row 9).
  const hooksPathConfig = execGit(['config', '--get', 'core.hooksPath'], { cwd });
  if (hooksPathConfig.exitCode === 0 && hooksPathConfig.stdout.trim() !== '') {
    const configuredPath = hooksPathConfig.stdout.trim();
    error(
      `core.hooksPath is set to "${configuredPath}"; a hook written to ${path.join(hooksDir.dir, 'pre-commit')} ` +
      `would never run. Wire commit-docs-guard into "${configuredPath}" manually, or unset core.hooksPath first.`,
      ERROR_REASON.COMMIT_DOCS_GUARD_HOOKS_PATH_SET,
    );
    return;
  }

  const hookPath = path.join(hooksDir.dir, 'pre-commit');
  const existing = platformReadSync(hookPath);
  if (existing !== null) {
    if (!isCommitDocsGuardHook(existing)) {
      error(
        `refusing to overwrite an existing pre-commit hook at ${hookPath} that GSD did not write. ` +
        `Remove or rename it, or wire commit-docs-guard into it by hand.`,
        ERROR_REASON.COMMIT_DOCS_GUARD_FOREIGN_HOOK,
      );
    }
    // Already ours. The launcher line names the install that enabled the hook: after a move of the
    // install only that line changes, and every other user edit stays (#7875).
    const launcherLine = /^GSD_RUN='.*'(?=\r?$)/m;
    const current = launcherLine.exec(buildCommitDocsGuardHookScript())?.[0];
    const found = launcherLine.exec(existing)?.[0];
    if (current !== undefined && found !== undefined && found !== current) {
      // `verbatim`: the line ends of the file stay as they are.
      platformWriteSync(hookPath, existing.replace(launcherLine, () => current), { verbatim: true });
      fs.chmodSync(hookPath, 0o755);
      output({ enabled: true, action: 'updated', path: hookPath }, raw, 'updated');
      return;
    }
    try { fs.chmodSync(hookPath, 0o755); } catch { /* best-effort */ }
    output({ enabled: true, action: 'already_enabled', path: hookPath }, raw, 'already_enabled');
    return;
  }

  platformWriteSync(hookPath, buildCommitDocsGuardHookScript());
  fs.chmodSync(hookPath, 0o755);
  output({ enabled: true, action: 'written', path: hookPath }, raw, 'enabled');
}

/**
 * `gsd-tools commit-docs-guard disable` — remove `.git/hooks/pre-commit`
 * ONLY when it is the hook we wrote (marker presence). Never deletes a
 * foreign hook (design row 5); a missing hook is a no-op success, not an
 * error (row 6).
 */
function cmdCommitDocsGuardDisable(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdCommitDocsGuardDisable');
  const cwd = ctx.worktreeRoot;
  const hooksDir = resolveCommitDocsGuardHooksDir(cwd);
  if (!hooksDir.ok || !hooksDir.dir) {
    error('not a git repository (or any of the parent directories)', ERROR_REASON.COMMIT_DOCS_GUARD_NOT_A_REPO);
    return;
  }

  const hookPath = path.join(hooksDir.dir, 'pre-commit');
  const existing = platformReadSync(hookPath);
  if (existing === null) {
    output({ disabled: true, action: 'noop', path: hookPath }, raw, 'noop');
    return;
  }
  if (!isCommitDocsGuardHook(existing)) {
    error(
      `refusing to remove the pre-commit hook at ${hookPath}: it does not carry the ` +
      `${COMMIT_DOCS_GUARD_MARKER} marker, so GSD did not write it.`,
      ERROR_REASON.COMMIT_DOCS_GUARD_FOREIGN_HOOK,
    );
  }

  fs.unlinkSync(hookPath);
  output({ disabled: true, action: 'removed', path: hookPath }, raw, 'disabled');
}

export = {
  effortSurfaceForHost,
  groupFilesBySubrepo,
  cmdGenerateSlug,
  cmdCurrentTimestamp,
  cmdListTodos,
  cmdListSeeds,
  deriveSeedIdentity,
  cmdVerifyPathExists,
  cmdHistoryDigest,
  cmdResolveModel,
  cmdResolveGranularity,
  cmdResolveExecution,
  cmdEffortSync,
  detectPhaseNumberFromFiles,
  resolvePhaseCommitDocsOverride,
  resolveCommitDocsPolicy,
  COMMIT_DOCS_SKIP_REASON,
  commitRefusal,
  commitDocsPolicyFor,
  cmdCommit,
  cmdCommitToSubrepo,
  cmdPrSubrepo,
  cmdSummaryExtract,
  cmdWebsearch,
  cmdProgressRender,
  cmdTodoComplete,
  cmdTodoMatchPhase,
  cmdScaffold,
  cmdStats,
  cmdCheckCommit,
  COMMIT_DOCS_GUARD_MARKER,
  buildCommitDocsGuardHookScript,
  cmdCommitDocsGuardEnable,
  cmdCommitDocsGuardDisable,
  _wsParseRetryAfter,
};
