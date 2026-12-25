/**
 * State Contract Module — `.planning/state.json` schema v1 (#3227).
 *
 * A **best-effort publisher** invoked at 11 step-boundary commands
 * (`state.*`, `phase.*`, `milestone.complete`). It composes existing
 * canonical owners; it introduces no second answer to any question GSD
 * already answers:
 *   - `planning-workspace.cjs`'s `planningPaths` for every `.planning/` path
 *     (workstream-aware — never re-derived here).
 *   - `roadmap-progress.cjs`'s `roadmapProgressTables` for the Progress rows:
 *     the table of every Progress section, in document order (#6643), each
 *     located by `locateRoadmapProgress` (#5761), the locator
 *     `deriveProgressFromRoadmap` also uses. It counts one of those tables, so
 *     with several `phases[]` lists more rows than it counts.
 *   - `phase-id.cjs`'s `isSentinelPhaseId` / `parsePhaseFromProse` for
 *     sentinel exclusion and STATE.md phase-token parsing.
 *   - `roadmap-parser.cjs`'s `getMilestoneInfo` for milestone identity.
 *   - `markdown-sectionizer.cjs`'s `collectSection` for the `## Phases`
 *     checkbox fallback.
 *   - `state-document.cjs`'s `stateFieldValue` + `frontmatter.cjs`'s
 *     `extractFrontmatter`/`stripFrontmatter` for STATE.md's `current_phase`.
 *   - `shell-command-projection.cjs`'s `platformReadSync`/`platformWriteSync`
 *     — the CLAUDE.md-designated single OS-facing I/O seam. `platformWriteSync`
 *     is ALREADY atomic (sibling tmp + `retryRenameSync`, Windows transient-
 *     lock retry, EXDEV fallback) — this module adds no sixth atomic-write
 *     helper (the repo already carries five).
 *   - `smart-entry.cjs`'s `classifyProject` for `next` — this is what makes
 *     "`next` equals smart-entry's recommended action" true BY CONSTRUCTION
 *     rather than by a second copy of the routing table.
 *
 * WHY NOT `PlanningSnapshot` / `buildPlanningInspect`. `PlanningSnapshot` is
 * an explicitly-additive INTERNAL diagnostic shape (ADR-3180 §8.1) still
 * growing across phases; freezing it as an external contract is the exact
 * Hyrum's-Law break `planning.inspect` (`src/planning-inspect.cts`) already
 * refused for the same reason (#2790). `state.json` declares its OWN flat,
 * minimal, six-key schema instead — see PUBLIC SURFACE below.
 *
 * NOT built (Gall's Law / Zawinski's Law — see `.gsd/phase/feat-3227-state-
 * contract/40-design.md`): a `--watch` mode, a reader API inside gsd-core, a
 * diff/event stream, a config toggle, milestone-scoping of `phases[]`. This
 * module answers "where is this project right now" and nothing else — a
 * request for document *contents* belongs to `planning.inspect`.
 *
 * REQUIRE-CYCLE HAZARD (the single most important implementation
 * constraint). `src/state.cts` imports THIS module, and `src/smart-entry.cts`
 * imports `state.cjs` and destructures `readStateHeadFreshness` off it at
 * MODULE LOAD time. A top-level `import smartEntry = require('./smart-entry.cjs')`
 * here would therefore close the cycle
 * `state.cjs -> state-contract.cjs -> smart-entry.cjs -> state.cjs`, binding
 * `readStateHeadFreshness` to `undefined` inside `smart-entry.cjs` and
 * throwing at its first call. Every owner below is required LAZILY, inside
 * the function body, via a small cached loader — never at module top level —
 * which also keeps this module's (and its owners') load cost off every
 * command that imports `state.cjs` but never reaches a publish boundary.
 * Someone will be tempted to "tidy" the lazy requires into top-level ones;
 * doing so reopens the cycle.
 *
 * `withPlanningLock` is deliberately NOT taken around the write (Rejected §3
 * of the design doc): it is not re-entrant, several phase commands already
 * hold it when they would call this publisher, and `platformWriteSync`'s
 * tmp+rename already makes each publish all-or-nothing without it.
 *
 * ADR-457 build-at-publish: source in src/state-contract.cts, compiled to
 * gsd-core/bin/lib/state-contract.cjs (gitignored).
 */

import path from 'node:path';
import fs from 'node:fs';
// #5060: `phase-status.cjs` is a LOAD-TIME LEAF — no top-level requires of
// its own (verification.cjs/plan-scan.cjs are required lazily, only inside
// `phaseStatus()`) — so importing it here at top level does not reopen the
// documented `state.cjs -> state-contract.cjs -> smart-entry.cjs -> state.cjs`
// require cycle the file header warns about.
import { WIRE_STATUS, parseRoadmapStatusCell } from './phase-status.cjs';
import { PHASE_ENTRY_BOLD_CLOSE_SRC, phaseEntryRegExp } from './phase-entry-grammar.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';

// ─── Public wire vocabulary ────────────────────────────────────────────────

export const STATE_CONTRACT_VERSION = '1.0.0';
export const STATE_CONTRACT_FLAVOR = 'core';

/** Key order of the emitted contract object — an observable, pinned by test. */
export const CONTRACT_KEY_ORDER = Object.freeze(['contract', 'flavor', 'milestone', 'phases', 'next', 'updated_at']);

/** Key order of each emitted phase object — an observable, pinned by test. */
export const PHASE_KEY_ORDER = Object.freeze(['number', 'name', 'status']);

/**
 * Frozen three-value phase status vocabulary. Conservative in what we send
 * (Postel's Law). #5060: identity-pinned to the Phase Status Module's own
 * `WIRE_STATUS` — this is not a copy, it IS that frozen object, so
 * `state-contract`'s `PHASE_STATUS` and `phase-status.cjs`'s `WIRE_STATUS`
 * can never independently drift.
 */
export const PHASE_STATUS = WIRE_STATUS;

/** Frozen `publishStateContract` result reasons. */
export const PUBLISH_REASON = Object.freeze({
  PUBLISHED: 'published',
  NO_PLANNING_DIR: 'no_planning_dir',
  WRITE_FAILED: 'write_failed',
});

export interface StateContractDeps {
  now?: () => number;
  classify?: (ctx: ProjectContext) => unknown;
}

interface StateContractPhase {
  number: string;
  name: string | null;
  status: string;
}

interface StateContractNext {
  command: string;
  label: string;
  reason: string;
}

export interface StateContractV1 {
  contract: string;
  flavor: string;
  milestone: string | null;
  phases: StateContractPhase[];
  next: StateContractNext | null;
  updated_at: string;
}

// ─── Lazy owner loader (breaks the state.cjs <-> smart-entry.cjs cycle) ────

interface Owners {
  planningPaths: typeof import('./planning-workspace.cjs')['planningPaths'];
  planningRoot: typeof import('./planning-workspace.cjs')['planningRoot'];
  commitDocsOptedOut: typeof import('./config-loader.cjs')['commitDocsOptedOut'];
  platformReadSync: typeof import('./shell-command-projection.cjs')['platformReadSync'];
  platformWriteSync: typeof import('./shell-command-projection.cjs')['platformWriteSync'];
  excludeFromGit: typeof import('./git-info-exclude.cjs')['excludeFromGit'];
  ignoreInTree: typeof import('./git-info-exclude.cjs')['ignoreInTree'];
  inspectIgnoreRule: typeof import('./git-info-exclude.cjs')['inspectIgnoreRule'];
  ruleFileChange: typeof import('./git-info-exclude.cjs')['ruleFileChange'];
  GIT_PROBE_TIMEOUT_MS: number;
  buildStateJsonTracked: typeof import('./planning-snapshot.cjs')['buildStateJsonTracked'];
  listUntrackedStateJson: typeof import('./planning-snapshot.cjs')['listUntrackedStateJson'];
  listStagedStateJsonRemovals: typeof import('./planning-snapshot.cjs')['listStagedStateJsonRemovals'];
  SCOPE: typeof import('./planning-scope.cjs')['SCOPE'];
  probeGitIgnored: typeof import('./config-loader.cjs')['probeGitIgnored'];
  resolveCommitDocsTiers: typeof import('./config-loader.cjs')['resolveCommitDocsTiers'];
  execGit: typeof import('./shell-command-projection.cjs')['execGit'];
  toPosixPath: typeof import('./shell-command-projection.cjs')['toPosixPath'];
  roadmapProgressTables: typeof import('./roadmap-progress.cjs')['roadmapProgressTables'];
  parseProgressPhaseCell: typeof import('./roadmap-progress.cjs')['parseProgressPhaseCell'];
  customPhaseIdTest: typeof import('./roadmap-progress.cjs')['customPhaseIdTest'];
  loadConfig: typeof import('./config-loader.cjs')['loadConfig'];
  isSentinelPhaseId: typeof import('./phase-id.cjs')['isSentinelPhaseId'];
  parsePhaseFromProse: typeof import('./phase-id.cjs')['parsePhaseFromProse'];
  resolvePhaseIdConvention: typeof import('./planning-workspace.cjs')['resolvePhaseIdConvention'];
  getMilestoneInfo: typeof import('./roadmap-parser.cjs')['getMilestoneInfo'];
  collectSection: typeof import('./markdown-sectionizer.cjs')['collectSection'];
  stateFieldValue: typeof import('./state-document.cjs')['stateFieldValue'];
  extractFrontmatter: typeof import('./frontmatter.cjs')['extractFrontmatter'];
  stripFrontmatter: typeof import('./frontmatter.cjs')['stripFrontmatter'];
  classifyProject: typeof import('./smart-entry.cjs')['classifyProject'];
}

let _owners: Owners | null = null;

/**
 * Lazily require every owner this module composes. MUST stay lazy — see the
 * "REQUIRE-CYCLE HAZARD" module-doc comment above. Cached after first call so
 * repeat invocations within one process (multiple publishes in one command,
 * or across the several boundary commands in a test run) pay the require
 * cost once.
 */
function owners(): Owners {
  if (_owners) return _owners;
  /* eslint-disable @typescript-eslint/no-require-imports */
  const planningWorkspaceMod = require('./planning-workspace.cjs') as typeof import('./planning-workspace.cjs');
  const shellCommandProjectionMod = require('./shell-command-projection.cjs') as typeof import('./shell-command-projection.cjs');
  const roadmapProgressMod = require('./roadmap-progress.cjs') as typeof import('./roadmap-progress.cjs');
  const phaseIdMod = require('./phase-id.cjs') as typeof import('./phase-id.cjs');
  const roadmapParserMod = require('./roadmap-parser.cjs') as typeof import('./roadmap-parser.cjs');
  const markdownSectionizerMod = require('./markdown-sectionizer.cjs') as typeof import('./markdown-sectionizer.cjs');
  const stateDocumentMod = require('./state-document.cjs') as typeof import('./state-document.cjs');
  const frontmatterMod = require('./frontmatter.cjs') as typeof import('./frontmatter.cjs');
  const configLoaderMod = require('./config-loader.cjs') as typeof import('./config-loader.cjs');
  const gitInfoExcludeMod = require('./git-info-exclude.cjs') as typeof import('./git-info-exclude.cjs');
  const smartEntryMod = require('./smart-entry.cjs') as typeof import('./smart-entry.cjs');
  const planningSnapshotMod = require('./planning-snapshot.cjs') as typeof import('./planning-snapshot.cjs');
  const planningScopeMod = require('./planning-scope.cjs') as typeof import('./planning-scope.cjs');
  /* eslint-enable @typescript-eslint/no-require-imports */
  _owners = {
    planningPaths: planningWorkspaceMod.planningPaths,
    planningRoot: planningWorkspaceMod.planningRoot,
    commitDocsOptedOut: configLoaderMod.commitDocsOptedOut,
    platformReadSync: shellCommandProjectionMod.platformReadSync,
    platformWriteSync: shellCommandProjectionMod.platformWriteSync,
    excludeFromGit: gitInfoExcludeMod.excludeFromGit,
    ignoreInTree: gitInfoExcludeMod.ignoreInTree,
    inspectIgnoreRule: gitInfoExcludeMod.inspectIgnoreRule,
    ruleFileChange: gitInfoExcludeMod.ruleFileChange,
    GIT_PROBE_TIMEOUT_MS: gitInfoExcludeMod.GIT_PROBE_TIMEOUT_MS,
    buildStateJsonTracked: planningSnapshotMod.buildStateJsonTracked,
    listUntrackedStateJson: planningSnapshotMod.listUntrackedStateJson,
    listStagedStateJsonRemovals: planningSnapshotMod.listStagedStateJsonRemovals,
    SCOPE: planningScopeMod.SCOPE,
    probeGitIgnored: configLoaderMod.probeGitIgnored,
    resolveCommitDocsTiers: configLoaderMod.resolveCommitDocsTiers,
    execGit: shellCommandProjectionMod.execGit,
    toPosixPath: shellCommandProjectionMod.toPosixPath,
    roadmapProgressTables: roadmapProgressMod.roadmapProgressTables,
    parseProgressPhaseCell: roadmapProgressMod.parseProgressPhaseCell,
    customPhaseIdTest: roadmapProgressMod.customPhaseIdTest,
    loadConfig: configLoaderMod.loadConfig,
    isSentinelPhaseId: phaseIdMod.isSentinelPhaseId,
    parsePhaseFromProse: phaseIdMod.parsePhaseFromProse,
    resolvePhaseIdConvention: planningWorkspaceMod.resolvePhaseIdConvention,
    getMilestoneInfo: roadmapParserMod.getMilestoneInfo,
    collectSection: markdownSectionizerMod.collectSection,
    stateFieldValue: stateDocumentMod.stateFieldValue,
    extractFrontmatter: frontmatterMod.extractFrontmatter,
    stripFrontmatter: frontmatterMod.stripFrontmatter,
    classifyProject: smartEntryMod.classifyProject,
  };
  return _owners;
}

// ─── milestone ──────────────────────────────────────────────────────────────

function buildMilestone(ctx: ProjectContext): string | null {
  try {
    const { value } = owners().getMilestoneInfo(ctx);
    if (!value) return null;
    // U+2014 EM DASH, spaced on both sides. Never fabricate a name — version
    // alone when no name-bearing evidence resolved (design row 21).
    return value.name && value.name.length > 0 ? `${value.version} — ${value.name}` : value.version;
  } catch {
    return null;
  }
}

// ─── phases: Progress-table (primary) enumerator ───────────────────────────

// #5626: under `milestone-prefixed` the phase id is the whole `M-NN` (`3-01`), so the id takes one optional
// `-NN` segment. Chosen by the convention value alone: every other convention keeps the dotted-only id, and
// the `\d+-\d+` shape stays an ordinary leading integer there. The cell grammar itself (#6643) is the Progress
// owner's `parseProgressPhaseCell` (given the convention). `leadingInteger` lists a digit-led cell the grammar refuses by its
// leading number (`3) C`, `3—C`, `01-setup`; `3-01. C` under a convention without `-NN` ids is phase 3), though the writers'
// row finder does not find it.
const MILESTONE_PREFIXED = 'milestone-prefixed';

/** The project's `phase_id_convention` (null when unset or unreadable), through its one owner. */
function phaseIdConventionOf(ctx: ProjectContext): string | null {
  try {
    return owners().resolvePhaseIdConvention(ctx);
  } catch {
    return null;
  }
}

function phasesFromProgressTable(
  rows: Record<string, string>[],
  convention: string | null,
  isCustomId: (id: string) => boolean,
): StateContractPhase[] {
  const { isSentinelPhaseId, parseProgressPhaseCell } = owners();
  const phases: StateContractPhase[] = [];
  for (const row of rows) {
    // #6643: the Progress owner's cell grammar, so a `Phase 3: C` row is listed like `3. C`.
    const parsed = parseProgressPhaseCell(row['Phase'] ?? '', { convention, leadingInteger: true, isCustomId });
    if (parsed === null) continue; // stray note row
    if (isSentinelPhaseId(parsed.id)) continue; // phase 0 / 999.x sentinels
    const name = parsed.name.length > 0 ? parsed.name : null;
    phases.push({ number: parsed.id, name, status: parseRoadmapStatusCell(row['Status']) });
  }
  return phases;
}

// ─── phases: `## Phases` checkbox fallback ─────────────────────────────────

// `- [x] **Phase 1: Foundation**` / `- [ ] **Phase 2.1: Hardening**`.
// The entry prefix (marker, box, bold token) is the phase-entry grammar's (#5764): capture
// group 1 is the box character, 2 the number, 3 the name.
const PHASE_BULLET_RE = phaseEntryRegExp(
  `Phase[ \\t]+(\\d+(?:\\.\\d+)*)[ \\t]*:?[ \\t]*([^*\\n]*)${PHASE_ENTRY_BOLD_CLOSE_SRC}`,
  'g',
  { state: 'captured', bold: 'required' },
);
// #5626: the same bullet under `milestone-prefixed`: the number capture takes one optional `-NN` segment.
const PHASE_BULLET_MILESTONE_RE = phaseEntryRegExp(
  `Phase[ \\t]+(\\d+(?:-\\d+)?(?:\\.\\d+)*)[ \\t]*:?[ \\t]*([^*\\n]*)${PHASE_ENTRY_BOLD_CLOSE_SRC}`,
  'g',
  { state: 'captured', bold: 'required' },
);

/**
 * STATE.md's current phase, via the same frontmatter-then-body chain
 * `cmdStateCompletePhase` uses (`stateFieldValue` owns the #1760 fallback
 * ladder). Any failure anywhere in the chain yields `null` — treat current
 * phase as unknown so every unchecked bullet is PENDING rather than
 * IN_PROGRESS by a guess.
 */
function currentPhaseFromState(statePath: string, convention: string | null): string | null {
  const { platformReadSync, extractFrontmatter, stripFrontmatter, stateFieldValue, parsePhaseFromProse } = owners();
  try {
    const raw = platformReadSync(statePath);
    if (raw === null) return null;
    const fm = extractFrontmatter(raw, statePath);
    const body = stripFrontmatter(raw);
    const { value } = stateFieldValue(fm, body, 'current_phase', 'Current Phase');
    if (!value) return null;
    return parsePhaseFromProse(value, convention).phase;
  } catch {
    return null;
  }
}

/**
 * Fallback enumerator when the ROADMAP carries no Progress table.
 *
 * Scoping to `## Phases` is load-bearing negative space (design "Not-
 * corruption" section): it is what keeps `- [x] 01-01: a plan` (a PLAN
 * bullet under `## Phase Details`) and `- ✅ **v1.0 MVP** - Phases 1-4`
 * (a MILESTONE bullet under `## Milestones`) from being read as phases. The
 * `**Phase N` anchor inside `PHASE_BULLET_RE` is the second layer of that
 * defence — a plan bullet's text never starts with `**Phase`.
 */
function phasesFromChecklist(
  roadmapContent: string,
  ctx: ProjectContext,
  statePath: string,
  convention: string | null,
): StateContractPhase[] {
  const { collectSection, isSentinelPhaseId } = owners();
  const section = collectSection(roadmapContent, (h) => /^phases$/i.test(h.text.trim()));
  if (!section) return [];

  const currentPhase = currentPhaseFromState(statePath, convention);
  const phases: StateContractPhase[] = [];
  let match: RegExpExecArray | null;
  const bulletRe = convention === MILESTONE_PREFIXED ? PHASE_BULLET_MILESTONE_RE : PHASE_BULLET_RE;
  const pattern = new RegExp(bulletRe.source, bulletRe.flags);
  while ((match = pattern.exec(section.body)) !== null) {
    const checked = match[1] === 'x' || match[1] === 'X';
    const number = match[2];
    if (isSentinelPhaseId(number)) continue;
    const name = match[3].replace(/\r$/, '').trim();
    const status = checked
      ? PHASE_STATUS.COMPLETE
      : (currentPhase !== null && number === currentPhase ? PHASE_STATUS.IN_PROGRESS : PHASE_STATUS.PENDING);
    phases.push({ number, name: name.length > 0 ? name : null, status });
  }
  return phases;
}

function buildPhases(ctx: ProjectContext, paths: { roadmap: string; state: string }): StateContractPhase[] {
  const { platformReadSync, roadmapProgressTables } = owners();
  try {
    let content = platformReadSync(paths.roadmap);
    if (content === null) return [];
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1); // strip leading BOM

    const convention = phaseIdConventionOf(ctx);
    const tables = roadmapProgressTables(content);
    if (tables.length > 0) {
      let phaseNaming: unknown = null;
      try { phaseNaming = owners().loadConfig(ctx, { persist: false, quiet: true }).phase_naming; } catch { /* unreadable config: declared ids only */ }
      return phasesFromProgressTable(tables.flatMap((t) => t.rows), convention, owners().customPhaseIdTest(content, phaseNaming));
    }
    return phasesFromChecklist(content, ctx, paths.state, convention);
  } catch {
    return [];
  }
}

// ─── next ───────────────────────────────────────────────────────────────────

function buildNext(ctx: ProjectContext, deps?: StateContractDeps): StateContractNext | null {
  try {
    const classify = (deps?.classify as Owners['classifyProject'] | undefined) ?? owners().classifyProject;
    const result = classify(ctx);
    const action = result.actions.find((a) => a.id === result.recommended);
    if (!action) return null;
    return { command: action.command, label: action.label, reason: result.summary };
  } catch {
    return null;
  }
}

// ─── Entry points ───────────────────────────────────────────────────────────

/**
 * Build the state-contract snapshot. PURE — writes nothing. Every stage is
 * independently try/caught (milestone, phases, next) so one bad document
 * cannot lose the others; `updated_at` and the frozen `contract`/`flavor`
 * keys always resolve.
 */
export function buildStateContract(ctx: ProjectContext, deps?: StateContractDeps): StateContractV1 {
  requireProjectContext(ctx, 'buildStateContract');
  const nowFn = deps?.now ?? Date.now;
  const updated_at = new Date(nowFn()).toISOString();

  // #2245 shape: `planningPaths` -> `planningDir` throws a plain Error for an
  // invalid GSD_WORKSTREAM/GSD_PROJECT segment. This call must not be hoisted
  // outside a try, or that throw escapes uncaught and breaks the invariant
  // this function is documented as upholding (see `getMilestoneInfo`'s
  // equivalent guard comment in src/roadmap-parser.cts for the same shape).
  let paths: { roadmap: string; state: string } | null;
  try {
    paths = owners().planningPaths(ctx);
  } catch {
    paths = null;
  }

  if (!paths) {
    return {
      contract: STATE_CONTRACT_VERSION,
      flavor: STATE_CONTRACT_FLAVOR,
      milestone: null,
      phases: [],
      next: null,
      updated_at,
    };
  }

  const milestone = buildMilestone(ctx);
  const phases = buildPhases(ctx, paths);
  const next = buildNext(ctx, deps);

  return {
    contract: STATE_CONTRACT_VERSION,
    flavor: STATE_CONTRACT_FLAVOR,
    milestone,
    phases,
    next,
    updated_at,
  };
}

/**
 * #5505: untrack every tracked publish path (the set W034 lists), staged and with the file kept on
 * disk, then write and stage the committed `.gitignore` rule beside each. The index removal runs
 * first: when git refuses it (staged content that differs from both HEAD and the work tree) nothing
 * else was written and the copy stays tracked for W034 to name. A rule that cannot be written or
 * staged rolls the removal back, so the next boundary retries. When that rollback fails too (one
 * `index.lock` blocks both), the removal stays staged with its rule written but not staged: the
 * next boundary finds that half-done state (a staged removal whose rule file holds our line and nothing
 * else new) and finishes it, whatever the tracked listing says. `--ignore-unmatch` and the rule writer
 * are idempotent, so rerunning is a no-op. `cmdCommit` carries the staged removals and rules into the
 * next scoped commit. A staged-removal listing git cannot answer ends the call: nothing to do.
 */
function untrackTrackedStateJson(ctx: ProjectContext): void {
  const cwd = ctx.projectRoot;
  const git = (args: string[]) => owners().execGit(['--literal-pathspecs', ...args], { cwd, timeout: owners().GIT_PROBE_TIMEOUT_MS });
  const tracked = owners().buildStateJsonTracked(ctx, owners().GIT_PROBE_TIMEOUT_MS).value;
  const removals = owners().listStagedStateJsonRemovals(ctx, owners().GIT_PROBE_TIMEOUT_MS);
  // Without the staged list there is no way to tell a half-done migration from the user's own `git rm --cached`.
  if (removals.scope === owners().SCOPE.UNREADABLE) return;
  const halfDone = removals.value;
  // Each copy answers for its own scope: a sibling workstream/project whose `commit_docs` is false, whose
  // `.gitignore` carries a `!` line for the file or is not a plain file, or holds edits of the user's own (staging
  // it would take them), keeps its copy tracked. A staged removal is ours only with the half-done signature: the
  // user's own `git rm --cached` leaves their rule file alone.
  const untrack = [...tracked, ...halfDone].filter((f) => {
    const dir = path.dirname(path.resolve(cwd, f));
    if (scopeOptsOutOfCommitDocs(ctx, dir)) return false;
    const change = ruleFileVsIndex(cwd, dir, git);
    return halfDone.includes(f) ? change === 'ours' : change !== 'edited';
  });
  if (untrack.length === 0) return;
  if (git(['rm', '--cached', '--ignore-unmatch', '-q', '--', ...untrack]).exitCode !== 0) return;
  const dirs = [...new Set(untrack.map((f) => path.dirname(path.resolve(cwd, f))))];
  // One `add` over every rule file keeps the staging all-or-nothing, like the removal above.
  const written = dirs.every((dir) => owners().ignoreInTree(dir, 'state.json'));
  // A rule file git ignores (a root `.*`) cannot be staged; it still hides the copy here, so the removal does not wait for it.
  const rules = written ? dirs.map((dir) => path.join(dir, '.gitignore')).filter((file) => owners().execGit(['check-ignore', '-q', '--', file], { cwd, timeout: owners().GIT_PROBE_TIMEOUT_MS }).exitCode !== 0) : [];
  const staged = written && (rules.length === 0 || git(['add', '--', ...rules]).exitCode === 0);
  if (!staged) git(['reset', '-q', '--', ...untrack]);
}

/**
 * How the rule file of `dir`'s `state.json` stands against the index: 'none' (nothing to stage yet), 'ours' (the
 * work tree holds our rule line and nothing else new), or 'edited' (the rule is negated, the file is not plain, or it
 * holds the user's own change). One reader of the diff with cmdCommit's carry (`ruleFileChange`). An untracked
 * `.gitignore` is the user's unless it is absent or holds only our line (a file an interrupted migration wrote).
 */
function ruleFileVsIndex(cwd: string, dir: string, git: (args: string[]) => ReturnType<Owners['execGit']>): 'none' | 'ours' | 'edited' {
  const rule = owners().inspectIgnoreRule(dir, 'state.json');
  if (rule.state !== 'absent' && rule.state !== 'present') return 'edited';
  const rel = owners().toPosixPath(path.relative(cwd, path.join(dir, '.gitignore')));
  if (git(['show', `:./${rel}`]).exitCode === 0) return owners().ruleFileChange(cwd, rel, 'state.json', false);
  if (rule.existing === '') return 'none';
  return rule.existing === `${rule.line}\n` ? 'ours' : 'edited';
}

/**
 * True when the commit policy turns `commit_docs` off for the scope whose copy sits in `dir`: the scope (workstream,
 * project) comes from the path, the lookup is config-loader's `commitDocsOptedOut`.
 */
function scopeOptsOutOfCommitDocs(ctx: ProjectContext, dir: string): boolean {
  const parts = path.relative(owners().planningRoot(ctx), dir).split(path.sep).filter(Boolean);
  const ws = parts.length >= 2 && parts[parts.length - 2] === 'workstreams' ? parts[parts.length - 1] : null;
  const project = (ws === null ? parts : parts.slice(0, -2))[0] ?? null;
  return owners().commitDocsOptedOut(ctx, ws, project);
}

/** Hide the derived file when the commit policy keeps planning in git: append the per-clone exclude entry (the owner applies the repo-ownership gate), then migrate a tracked copy (the publisher passes no phase override: it has no phase context). */
function excludeWhenGitOwns(ctx: ProjectContext, stateDir: string): void {
  const cwd = ctx.projectRoot;
  const commitDocs = owners().loadConfig(ctx, { persist: false, quiet: true })['commit_docs'];
  if (!owners().resolveCommitDocsTiers(undefined, commitDocs, () => owners().probeGitIgnored(ctx, '.planning/', undefined, true) ?? true).resolved) return;
  // A negated active copy still lets its siblings migrate: each copy answers for itself.
  const migrate = owners().excludeFromGit(cwd, stateDir, 'state.json') || owners().inspectIgnoreRule(stateDir, 'state.json').state === 'negated';
  // An untracked copy of another scope (a finished workstream) has no publish of its own to hide it.
  for (const f of owners().listUntrackedStateJson(ctx, owners().GIT_PROBE_TIMEOUT_MS).value) {
    const dir = path.dirname(path.resolve(cwd, f));
    if (!scopeOptsOutOfCommitDocs(ctx, dir)) owners().excludeFromGit(cwd, dir, 'state.json');
  }
  if (migrate) untrackTrackedStateJson(ctx);
}

/**
 * Publish the state-contract snapshot to `<planning>/state.json`. NEVER
 * throws for a `ProjectContext`, whatever the planning tree holds (acceptance
 * criterion 3: the parent boundary command's exit code and stdout must be
 * unchanged whatever happens here). A value that is not a `ProjectContext` is a
 * programming error, not a state of the project: `requireProjectContext` rejects
 * it before the best-effort region begins (ADR-4908 section 3), so no caller can
 * mistake a string root for a project that failed to publish.
 *
 * No `.planning/` directory at all: writes nothing, creates nothing. This
 * guard is essential — `platformWriteSync` does `mkdirSync(dirname,
 * {recursive:true})`, so without it the publisher would conjure a
 * `.planning/` tree inside a non-GSD directory.
 *
 * `withPlanningLock` is deliberately NOT taken here — see the module-doc
 * "REQUIRE-CYCLE HAZARD" section's sibling note: it is not re-entrant and
 * several phase commands already hold it when they call this publisher, so
 * acquiring it here would throw in exactly the situation this function must
 * never perturb. `platformWriteSync`'s sibling-tmp + rename already makes
 * each publish all-or-nothing without it.
 */
export function publishStateContract(ctx: ProjectContext, deps?: StateContractDeps): { published: boolean; reason: string } {
  requireProjectContext(ctx, 'publishStateContract');
  try {
    const { planningPaths, platformWriteSync } = owners();
    // Resolve the planning root BEFORE anything else. A resolution failure
    // (invalid GSD_WORKSTREAM/GSD_PROJECT segment — the #2245 shape) means no
    // write was ever attempted, so it must map to `no_planning_dir`, not
    // `write_failed` — that reason is reserved for an attempted-and-failed
    // write, and reporting it here would send a caller looking at disk
    // permissions for a problem that isn't there.
    let paths: { planning: string };
    try {
      paths = planningPaths(ctx);
    } catch {
      return { published: false, reason: PUBLISH_REASON.NO_PLANNING_DIR };
    }
    if (!fs.existsSync(paths.planning)) {
      return { published: false, reason: PUBLISH_REASON.NO_PLANNING_DIR };
    }

    const snapshot = buildStateContract(ctx, deps);
    const statePath = path.join(paths.planning, 'state.json');
    try {
      platformWriteSync(statePath, JSON.stringify(snapshot, null, 2) + '\n');
    } catch {
      return { published: false, reason: PUBLISH_REASON.WRITE_FAILED };
    }

    try {
      excludeWhenGitOwns(ctx, path.dirname(statePath));
    } catch {
      // REQ-SC-04: ignoring is optional; never perturb the publish result.
    }

    return { published: true, reason: PUBLISH_REASON.PUBLISHED };
  } catch {
    return { published: false, reason: PUBLISH_REASON.WRITE_FAILED };
  }
}
