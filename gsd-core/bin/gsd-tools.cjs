#!/usr/bin/env node

/**
 * GSD Tools — CLI utility for GSD workflow operations.
 *
 * Replaces repetitive inline bash patterns across ~50 GSD command/workflow/agent files.
 * Centralizes: config parsing, model resolution, phase lookup, git commits, summary verification.
 *
 * Usage: node gsd-tools.cjs <command> [args] [--raw] [--pick <field>]
 *
 * Atomic Commands:
 *   state load                         Load project config + state
 *   state json                         Output STATE.md frontmatter as JSON
 *   state update <field> <value>       Update a STATE.md field
 *   state get [section]                Get STATE.md content or section
 *   state patch --field val ...        Batch update STATE.md fields
 *   state begin-phase --phase N --name S --plans C  Update STATE.md for new phase start
 *   state signal-waiting --type T --question Q --options "A|B" --phase P  Write WAITING.json signal
 *   state signal-resume                Remove WAITING.json signal
 *   resolve-model <agent-type>         Get model for agent based on profile
 *   find-phase <phase> [--milestone <v>] Find phase directory by number
 *   select-revert-commits (--phase P | --plan NN-MM) --range R
 *                                       List commits within R whose DECLARED conventional-commit
 *                                       scope identifies P or NN-MM (exact match; phase mode also
 *                                       accepts a NN-MM-scoped commit). Used by /gsd:undo (#4661).
 *   commit <message> [--files f1 f2] [--no-verify]   Commit planning docs
 *   commit-docs-guard enable|disable   Opt-in .git/hooks/pre-commit guard
 *                                       that refuses a commit staging
 *                                       .planning/ when commit_docs is false
 *   commit-to-subrepo <msg> --files f1 f2  Route commits to sub-repos
 *   verify-summary <path>              Verify a SUMMARY.md file
 *   generate-slug <text>               Convert text to URL-safe slug
 *   current-timestamp [format]         Get timestamp (full|date|filename)
 *   list-todos [area]                  Count and enumerate pending todos
 *   list-seeds [status]                List captured seeds (optional status filter)
 *   verify-path-exists <path>          Check file/directory existence
 *   quick-tasks-task-json --run <id> | --quick-id <id> --quick-modes <set>
 *                                      Write the quick task's TASK.json when an
 *                                      annotated hook is scheduled (#6533);
 *                                      without --run the description is read
 *                                      from stdin.
 *   quick-tasks-migrate                Migrate STATE.md's "Quick Tasks Completed"
 *                                      table onto the canonical schema (#3730).
 *                                      No-op when absent or already canonical.
 *   quick-tasks-log --run <id>         Log the task of a run as such a row
 *                                      (#7888); prints why when it logs none.
 *   quick-tasks-append --task <text>   Append a row to STATE.md's "Quick Tasks
 *                                      Completed" table (schema-backed via
 *                                      markdown-table.cjs; #2133/ADR-2143).
 *                                      Fails loud (non-zero exit) on a missing
 *                                      or unrecognized table instead of the old
 *                                      awk NF-2 silent-skip guess. A --task
 *                                      over 240 chars is written in full with
 *                                      a `warnings` entry, exit 0 (#5830).
 *   config-ensure-section              Initialize .planning/config.json
 *   history-digest                     Aggregate all SUMMARY.md data
 *   summary-extract <path> [--fields]  Extract structured data from SUMMARY.md
 *   state-snapshot                     Structured parse of STATE.md
 *   phase-plan-index <phase>           Index plans with waves and status
 *   websearch <query>                  Search web via Brave API (if configured)
 *     [--limit N] [--freshness day|week|month]
 *
 * Phase Operations:
 *   phase next-decimal <phase>         Calculate next decimal phase number
 *   phase add <description> [--id ID]   Append new phase to roadmap + create dir
 *   phase insert <after> <description> Insert decimal phase after existing
 *   phase remove <phase> [--force]     Remove phase, renumber all subsequent
 *   phase complete <phase>             Mark phase done, update state + roadmap
 *
 * Roadmap Operations:
 *   roadmap get-phase <phase>          Extract phase section from ROADMAP.md
 *   roadmap analyze                    Full roadmap parse with disk status
 *   roadmap update-plan-progress <N>   Update progress table row from disk (PLAN vs SUMMARY counts)
 *   roadmap annotate-dependencies <N>  Add wave dependency notes + cross-cutting constraints to ROADMAP.md
 *   roadmap validate                   Validate phase ID convention compliance
 *   roadmap upgrade [--apply] --convention <milestone-prefixed|bracket>  Migrate phase IDs (dry-run by default)
 *
 * Requirements Operations:
 *   requirements mark-complete <ids>   Mark requirement IDs as complete in REQUIREMENTS.md
 *                                      Accepts: REQ-01,REQ-02 or REQ-01 REQ-02 or [REQ-01, REQ-02]
 *   requirements ready-ids <plan-path> <ids>  Read-only: which of <ids> are safe to mark-complete now
 *                                      (no sibling *-PLAN.md in the same phase dir still missing its SUMMARY for that ID)
 *   requirements revert-phase <ids>   Revert requirement IDs out of Complete (checkbox + traceability row);
 *                                      gaps_found-only, never call on the pass path
 *
 * Milestone Operations:
 *   milestone complete <version> (--confirm | --dry-run)
 *                                      Archive milestone, create MILESTONES.md — one of the two is required
 *     --confirm                      REQUIRED to mutate (#3726): the archive is irreversible (ROADMAP/
 *                                    REQUIREMENTS archived, phase dirs MOVED, STATE.md rewritten), so
 *                                    without this flag the command refuses and mutates nothing
 *     --dry-run                      Preview what would move, mutates nothing (no --confirm needed; #2118)
 *     [--name <name>]
 *     [--no-archive-phases]          Skip moving phase dirs to milestones/vX.Y-phases/ (archived by default)
 *     [--archive-quick]              Move .planning/quick/* dirs to milestones/vX.Y-quick/ + reset the
 *                                    Quick Tasks Completed table (#2142; opt-in, default OFF)
 *     [--release-map <file>]         Archive a per-repository release map (JSON array of
 *                                    {repo, release, reference, environment, status, tag}) as
 *                                    milestones/vX.Y-RELEASE-MAP.json and record it in MILESTONES.md
 *                                    (#5706; validated before any write, absent = unchanged)
 *
 *   milestone next-step <version>      Route the milestone-end step from the audit file: {route: audit|gap-closure|close,
 *                                      next_command, ...}; missing/stale/unknown audit -> audit (#6724)
 *
 *   milestone release-tags --map <file.json> [--dry-run]
 *                                      Preflight, then create annotated tags per sub-repo from a JSON array of
 *                                      {repo, tag, ref?, message?, skip?}; never pushes, never overwrites (#5705)
 *
 *   milestone archive-quick <version>  Move .planning/quick/* dirs to milestones/vX.Y-quick/ + reset the
 *                                      Quick Tasks Completed table, WITHOUT the milestone complete close-out
 *                                      (no ROADMAP/REQUIREMENTS/MILESTONES.md writes, no completion guards);
 *                                      safe against an already-completed milestone (#2142 escalation)
 *     [--dry-run]                     Preview what would move, mutates nothing
 *
 * User Story Validation:
 *   user-story validate --story "..."  Validate "As a / I want to / so that" format
 *                                      Returns JSON { valid, errors[], slots: {role,capability,outcome} | null }
 *                                      --pick valid  Emit bare boolean (for workflow boolean checks)
 *
 * Drift Guard (ADR-22):
 *   drift-guard authority                Resolve effective source-grounding authority
 *                                        (reads plan_review.source_grounding_authority + intel.enabled from config)
 *   drift-guard severity --status <S>    Classify a symbol verdict into { severity, hardBlock }
 *     [--authority <A>]                  Status: VERIFIED|MISSING|AMBIGUOUS|UNCHECKABLE
 *                                        Authority: grep|intel|treesitter|lsp|scip (default: config-resolved)
 *   drift-guard phase-status [--phase N]     Compare STATE.md vs ROADMAP.md phase status
 *
 * Validation:
 *   validate consistency               Check phase numbering, disk/roadmap sync
 *   validate health [--repair]         Check .planning/ integrity, optionally repair
 *   validate agents                    Check GSD agent installation status
 *
 * Planning Snapshot:
 *   planning inspect                   Read-only schema-v1 canonical planning snapshot
 *                                      (milestone identity, active phase, per-phase
 *                                      verification/roadmap-acceptance/UAT evidence kept
 *                                      separate, requirement rows with mapped-phase
 *                                      traceability, plan/task rows with planned+changed
 *                                      file provenance, and independent accepted_phases /
 *                                      completed_plans / halted_plans fractions). Takes no
 *                                      arguments.
 *
 * Progress:
 *   progress [json|table|bar]          Render progress in various formats
 *
 * Todos:
 *   todo complete <filename>           Move todo from pending to completed
 *
 * UAT Audit:
 *   audit-uat                           Scan all phases for unresolved UAT/verification items
 *   uat render-checkpoint --file <path> Render the current UAT checkpoint block
 *   uat classify-coverage --summary <path> Classify a SUMMARY coverage block into auto-passed vs human-UAT (#1602)
 *
 * Code Review History:
 *   query review.id-seed --phase <N>    Highest finding number per prefix over every review artifact (#6699)
 *   query review.check-ids --phase <N>  Warn when REVIEW.md reuses finding ids of earlier passes
 *   query review.open-findings --phase <N> [--scope critical_warning|all] [--format json|ids|summary|carried] [--fix-report <path>] [--carried-out <path>]
 *                                       Open in-scope findings absent from the current REVIEW.md, with text
 *   query review.archive-pass --phase <N>
 *                                       Copy REVIEW.md to REVIEW.pass-<k>.md before a pass overwrites it
 *   (each also takes --phase-dir <dir>, a phase directory inside .planning)
 *
 * Open Artifact Audit:
 *   audit-open [--json]                 Scan all .planning/ artifact types for unresolved items
 *
 * Intel:
 *   intel query <term>             Query intel files for a term
 *   intel status                   Show intel file freshness
 *   intel update                   Trigger intel refresh (returns agent spawn hint)
 *   intel diff                     Show changed intel entries since last snapshot
 *   intel snapshot                 Save current intel state as diff baseline
 *   intel patch-meta <file>        Update _meta.updated_at in an intel file
 *   intel validate                 Validate intel file structure
 *   intel extract-exports <file>   Extract exported symbols from a source file
 *   intel api-surface               Render api-map.json into API-SURFACE.md
 *
 * Scaffolding:
 *   scaffold context --phase <N>       Create CONTEXT.md template
 *   scaffold uat --phase <N>           Create UAT.md template
 *   scaffold verification --phase <N>  Create VERIFICATION.md template
 *   scaffold phase-dir --phase <N>     Create phase directory
 *     --name <name>
 *
 * Frontmatter CRUD:
 *   frontmatter get <file> [--field k] Extract frontmatter as JSON
 *   frontmatter set <file> --field k   Update single frontmatter field
 *     --value jsonVal
 *   frontmatter merge <file>           Merge JSON into frontmatter
 *     --data '{json}'
 *   frontmatter validate <file>        Validate required fields
 *     --schema plan|summary|verification
 *
 * Verification Suite:
 *   verify plan-structure <file> [--replay]  Check PLAN.md structure + tasks
 *   verify phase-completeness <phase>  Check all plans have summaries
 *   verify references <file>           Check @-refs + paths resolve
 *   verify commits <h1> [h2] ...      Batch verify commit hashes
 *   verify artifacts <plan-file>       Check must_haves.artifacts
 *   verify key-links <plan-file>       Check must_haves.key_links
 *   verify schema-drift <phase> [--skip]  Detect schema file changes without push
 *   verify codebase-drift                Detect structural drift since last codebase map (#2003)
 *
 * Template Fill:
 *   template fill summary --phase N    Create pre-filled SUMMARY.md
 *     [--plan M] [--name "..."]
 *     [--fields '{json}']
 *   template fill plan --phase N       Create pre-filled PLAN.md
 *     [--plan M] [--type execute|tdd]
 *     [--wave N] [--fields '{json}']
 *   template fill verification         Create pre-filled VERIFICATION.md
 *     --phase N [--fields '{json}']
 *
 * State Progression:
 *   state advance-plan                 Increment plan counter
 *   state record-metric --phase N      Record execution metrics
 *     --plan M --duration Xmin
 *     [--tasks N] [--files N]
 *   state update-progress              Recalculate progress bar
 *   state add-decision --summary "..."  Add decision to STATE.md
 *     [--phase N] [--rationale "..."]
 *     [--summary-file path] [--rationale-file path]
 *   state add-blocker --text "..."     Add blocker
 *     [--text-file path]
 *   state resolve-blocker --text "..." Remove blocker
 *   state record-session               Update session continuity
 *     --stopped-at "..."
 *     [--resume-file path]
 *     [--session ID] [--role TEXT] [--role-id SLUG]   Also write .planning/sessions/<ID>.json
 *   state session-resume               Resume this session: record it, repair a legacy paused status, remove its own handoff
 *     [--session ID] [--role TEXT] [--role-id SLUG] [--action TEXT] [--handoff NAME] [--keep-handoff]
 *   state sessions                     List handoffs and session records; who owns each (read-only)
 *     [--session ID] [--role TEXT] [--role-id SLUG]
 *
 * Compound Commands (workflow-specific initialization):
 *   init execute-phase <phase>         All context for execute-phase workflow
 *   init plan-phase <phase>            All context for plan-phase workflow
 *   init new-project                   All context for new-project workflow
 *   init new-milestone                 All context for new-milestone workflow
 *   init quick <description>           All context for quick workflow
 *   init resume                        All context for resume-project workflow
 *   init verify-work <phase>           All context for verify-work workflow
 *   init phase-op <phase>              Generic phase operation context
 *   init todos [area]                  All context for todo workflows
 *   init milestone-op                  All context for milestone operations
 *   init map-codebase                  All context for map-codebase workflow
 *   init progress                      All context for progress workflow
 *
 * Documentation:
 *   docs-init                            Project context for docs-update workflow
 *
 * Learnings:
 *   learnings list                       List all global learnings (JSON)
 *   learnings query --tag <tag>          Query learnings by tag
 *   learnings copy                       Copy from current project's LEARNINGS.md
 *   learnings prune --older-than <dur>   Remove entries older than duration (e.g. 90d)
 *   learnings delete <id>                Delete a learning by ID
 *
 * Loop Extension Point Queries (ADR-857 phase 3c):
 *   loop render-hooks <point>            Resolve + render active Capability hooks at a loop point
 *                                        [--config-dir <path>] [--runtime <r>] [--active-cap <capId>]
 *                                        [--after-fingerprint <phaseDir>] (#5105: skip verify:post
 *                                        steps whose declared artifact already exists in phaseDir)
 *                                        Returns JSON envelope { point, activeHooks, rendered }
 *                                        [--context quick|quick-legacy|quick-batch-legacy] (#6533, ADR-6178:
 *                                        filter by executionContexts; default is the phase loop)
 *                                        [--quick <quick_id> --quick-modes <set>] required with, and only with,
 *                                        --context quick, which adds the quickContext key (null when no hook)
 *                                        Valid points: discuss:pre/post, plan:pre/post,
 *                                        execute:pre/wave:pre/wave:post/post, verify:pre/post, ship:pre/post
 *                                        --runtime: override the auto-detected runtime (#2003) so the config
 *                                                   dir resolves to that runtime's home even when
 *                                                   .planning/config.json persists a different runtime.
 *
 * Capability State (ADR-857 phase 4b):
 *   capability state [--config-dir <path>] [--runtime <r>]  Resolve per-capability install/surface/hook-activation state
 *                                           Returns JSON envelope { runtimeConfigDir, capabilities[] }
 *                                           --config-dir: runtime config dir (default: auto-detect current runtime)
 *                                           --runtime: override the auto-detected runtime (#2003); bypasses the
 *                                                      GSD_RUNTIME → config.runtime → 'claude' precedence so a
 *                                                      repo with a persisted runtime can still resolve another
 *                                                      runtime's config dir (e.g. driving Claude Code from a
 *                                                      repo that persists runtime:"codex").
 *
 * GSD-2 Migration:
 *   from-gsd2 [--path <dir>] [--force] [--dry-run]
 *             Import a GSD-2 (.gsd/) project back to GSD v1 (.planning/) format
 */

// #5183: Node's on-disk compile cache, so later runs reuse V8's compiled code
// for unchanged modules. Only as the entry (a test require() is unaffected),
// skipped under V8 coverage, optional (Bun stubs it), and never fatal.
// NODE_DISABLE_COMPILE_CACHE (any value) turns it off.
if (require.main === module && !process.env.NODE_V8_COVERAGE) {
  try { require('node:module').enableCompileCache?.(); } catch { /* optimization only */ }
}

const fs = require('fs');
const path = require('path');

// #2002 — self-healing runtime build. The compiled ./lib/*.cjs modules this
// entrypoint require()s below are gitignored build artifacts (ADR-457), shipped
// prebuilt in the npm tarball. The Claude Code plugin-marketplace channel never
// runs `npm run build:lib` or bin/install.js, so on that path they can be
// absent and every command dies at module load. Compile them once (lock-guarded,
// idempotent, a no-op when already built) before the ./lib requires run.
const { ensureRuntimeBuild } = require('./ensure-runtime-build.cjs');
try {
  ensureRuntimeBuild();
} catch (bootErr) {
  process.stderr.write((bootErr && bootErr.message ? bootErr.message : String(bootErr)) + '\n');
  // Fatal bootstrap failure before the CLI's ExitError/runMain machinery (which
  // lives in ./lib) is available to load, so a direct exit is the only option.
  // #3910: this call runs BEFORE ./lib/cli-exit.cjs is even required, so the
  // registered-exit seam (runMain/ExitError/terminateNow) does not exist yet
  // at this point in the process's lifetime — there is nothing to route
  // through. This is the second (and only other) sanctioned allowlist entry
  // for local/require-registered-exit, alongside terminateNow's own body.
  // #3914: n/no-process-exit and local/require-registered-exit are
  // complementary, not predecessor/successor (see eslint.config.mjs and
  // docs/adr/3889-process-exit-contract.md) — both remain 'error' on this
  // glob, so both need a disable directive here.
  // eslint-disable-next-line n/no-process-exit, local/require-registered-exit
  process.exit(1);
}

const { ExitError, runMain, resolveContractVersion, writeAllSync } = require('./lib/cli-exit.cjs');
const io = require('./lib/io.cjs');
const { error, ERROR_REASON, setJsonErrorMode, output, formatDiagnosticToken, captureStdoutMaybeSync, resolveAtFileOutput, printableArg, setMissingVerb } = io;
const { resolveProjectContext } = require('./lib/project-context.cjs');

// The file-path verbs in SKIP_ROOT_RESOLUTION (template, frontmatter, verify-path-exists) keep the invoking directory as the base
// a relative file argument resolves against (#2844): the library function gets the context of that directory, the resolved one
// only when the two name the same root. The project-scoped skip commands (research-store, research-plan) take `ctx` itself.
function invokingDirCtx(cwd, ctx) {
  return path.resolve(cwd) === ctx.projectRoot ? ctx : resolveProjectContext(cwd, { explicit: cwd });
}

// #1754: CLI skew detection — warn (stderr, non-blocking) if this gsd-tools.cjs
// is NOT the project-local install while a project-local install exists. Catches
// the shadowing scenario from #1748 (stale global canary shadowing project-local).
// #6820 (ADR-4908): keyed on the ProjectContext main() resolves once, so `--cwd`
// and `--project-dir` name the project the check looks in (it used to walk up
// from process.cwd() at module load).
function warnOnCliSkew(ctx) {
  try {
    const skew = require('./lib/cli-skew-check.cjs');
    const projectLocal = path.join(ctx.projectRoot, '.claude', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const warning = skew.checkCliSkew({
      resolvedPath: path.resolve(__filename),
      projectRoot: ctx.projectRoot,
      projectLocalExists: fs.existsSync(projectLocal),
    });
    if (warning) process.stderr.write(warning + '\n');
  } catch { /* advisory — never block */ }
}

const { resolveActiveWorkstream, applyResolvedWorkstreamEnv, peekActiveWorkstream } = require('./lib/active-workstream-store.cjs');
const {
  specFor, GLOBAL_FLAGS, CLI_SURFACE, REFUSED_VERBS, isCovered, withoutIgnoredFlags, canonicalVerbWords, ownedPassthroughAt,
  readGlobalValue, splitDottedCommand,
} = require('./lib/cli-surface.cjs');

// #5865: every ./lib module below is required on first use instead of here, so
// a command loads only the modules it runs. The requires above stay eager:
// main() uses each of them before it dispatches any command except
// run-with-timeout. Dispatch, its order and every command's output are
// unchanged; only the moment each require() runs moves. One visible trace of
// the move: a stack trace through a function binding below shows one more
// frame, the wrapper's.
//
// A namespace binding (lazyModule) is a proxy that requires its module on the
// first property access; a function binding (lazyFn) is a wrapper that
// requires its module when it is first called. Both take the module from
// loadLib(), which requires each id once and keeps what it got, so every
// binding to a module uses one instance from its first use on, as every
// binding did from load before. A module placed in require.cache before that
// first use is the one used.
//
// A ./lib module's top-level code now runs at first use, or not at all. In the
// ~220 modules these requires used to load (audited for #5865), the top-level
// code that does more than define things is: the exit handlers in state and
// planning-workspace, which remove only locks those modules take; reads of
// shipped data files (configuration's two manifests, runtime-name-policy's
// alias manifest, model-catalog's catalog, with GSD_MODEL_CATALOG as its
// fallback path); learnings' capture of the home directory; and io's capture
// of the temp directory (io stays eager). Nothing in this file changes those
// inputs before a command runs. Code that reads argv or stdin sits behind
// `require.main === module` and never runs on a require. No require that
// runs while a module loads closes a cycle (the requires that close one in the
// full graph, e.g. frontmatter and frontmatter-splice, sit inside functions and
// run at call time), so the order modules load in cannot change what one sees
// of another. tests/gsd-tools-lazy-lib-load.test.cjs
// pins the load set.
const loadedLibModules = new Map();
function loadLib(id) {
  let mod = loadedLibModules.get(id);
  if (mod === undefined) {
    mod = require(id);
    loadedLibModules.set(id, mod);
  }
  return mod;
}

function lazyFn(id, name) {
  return (...args) => loadLib(id)[name](...args);
}

function lazyModule(id) {
  const load = () => loadLib(id);
  return new Proxy(Object.create(null), {
    get: (_target, key) => load()[key],
    set: (_target, key, value) => { load()[key] = value; return true; },
    has: (_target, key) => key in load(),
    ownKeys: () => Reflect.ownKeys(load()),
    getOwnPropertyDescriptor: (_target, key) => {
      const desc = Object.getOwnPropertyDescriptor(load(), key);
      // A proxy may not report a property as non-configurable when its target
      // lacks it; the target here is an empty object, so report it configurable.
      if (desc) desc.configurable = true;
      return desc;
    },
  });
}

const planningDir = lazyFn('./lib/planning-workspace.cjs', 'planningDir');
const planningRoot = lazyFn('./lib/planning-workspace.cjs', 'planningRoot');
const state = lazyModule('./lib/state.cjs');
const phase = lazyModule('./lib/phase.cjs');
const roadmap = lazyModule('./lib/roadmap.cjs');
// #3024: resolve skills root for the sync-skills workflow (install.js is not
// shipped in installed trees; gsd-tools IS shipped, so the workflow calls this).
const getGlobalSkillsBase = lazyFn('./lib/runtime-homes.cjs', 'getGlobalSkillsBase');
const isRegisteredRuntimeId = lazyFn('./lib/runtime-homes.cjs', 'isRegisteredRuntimeId');
// #1561 — assumption-delta advisory checkpoint detector (pure function).
const detectAssumptionDelta = lazyFn('./lib/assumption-delta.cjs', 'detectAssumptionDelta');
const verify = lazyModule('./lib/verify.cjs');
const config = lazyModule('./lib/config.cjs');
const estimateCli = lazyModule('./lib/estimate-cli.cjs');
const template = lazyModule('./lib/template.cjs');
const milestone = lazyModule('./lib/milestone.cjs');
const milestoneReleaseTags = lazyModule('./lib/milestone-release-tags.cjs');
const milestoneNextStep = lazyModule('./lib/milestone-next-step.cjs');
const commands = lazyModule('./lib/commands.cjs');
const runtimeIdentity = lazyModule('./lib/runtime-identity.cjs');
const laneEvidence = lazyModule('./lib/lane-evidence.cjs');
const init = lazyModule('./lib/init.cjs');
const frontmatter = lazyModule('./lib/frontmatter.cjs');
const workstream = lazyModule('./lib/workstream.cjs');
const docs = lazyModule('./lib/docs.cjs');
const learnings = lazyModule('./lib/learnings.cjs');
const gapChecker = lazyModule('./lib/gap-checker.cjs');
const routeStateCommand = lazyFn('./lib/state-command-router.cjs', 'routeStateCommand');
const routeVerifyCommand = lazyFn('./lib/verify-command-router.cjs', 'routeVerifyCommand');
const routeEvalCommand = lazyFn('./lib/eval-command-router.cjs', 'routeEvalCommand');
const evalMod = lazyModule('./lib/eval.cjs');
const routeVerificationCommand = lazyFn('./lib/verification-command-router.cjs', 'routeVerificationCommand');
const routePlanningCommand = lazyFn('./lib/planning-command-router.cjs', 'routePlanningCommand');
const verification = lazyModule('./lib/verification.cjs');
const routeInitCommand = lazyFn('./lib/init-command-router.cjs', 'routeInitCommand');
// Stale-bake guard (#1688): warns once when a model config file is newer than the
// baked agent files on static-frontmatter runtimes (codex/opencode/kilo).
// Invoked from case 'init' below.
const warnIfStaleBake = lazyFn('./lib/stale-bake-guard.cjs', 'warnIfStaleBake');
const loopResolver = lazyModule('./lib/loop-resolver.cjs');
const brokenWindows = lazyModule('./lib/broken-windows.cjs');
const routePhaseCommand = lazyFn('./lib/phase-command-router.cjs', 'routePhaseCommand');
const routePhasesCommand = lazyFn('./lib/phases-command-router.cjs', 'routePhasesCommand');
const routeValidateCommand = lazyFn('./lib/validate-command-router.cjs', 'routeValidateCommand');
const routeRoadmapCommand = lazyFn('./lib/roadmap-command-router.cjs', 'routeRoadmapCommand');
// #3676 (Phase 4, epic #3344): quick-batch is a first-party, always-on
// command family (like `/gsd:quick`) — wired directly into
// HOST_COMMAND_ROUTERS, not the opt-in capability-registry/`activationKey`
// path graphify uses.
const routeQuickBatchCommand = lazyFn('./lib/quick-batch-command-router.cjs', 'routeQuickBatchCommand');
// #7877: the run context. `--run` and `@run:` load it, and nothing else does.
const routeRunCommand = lazyFn('./lib/run-command-router.cjs', 'routeRunCommand');
const readRun = lazyFn('./lib/run-context.cjs', 'readRun');
const substituteRunRefs = lazyFn('./lib/run-context.cjs', 'substituteRunRefs');
const routeCapabilityCommand = lazyFn('./lib/capability-command-router.cjs', 'routeCapabilityCommand');
const agentCommandRouter = lazyModule('./lib/agent-command-router.cjs');
const routeAgentCommand = lazyFn('./lib/agent-command-router.cjs', 'routeAgentCommand');
const smartEntryMod = lazyModule('./lib/smart-entry.cjs');
const routeCheckCommand = lazyFn('./lib/check-command-router.cjs', 'routeCheckCommand');
const routeTaskCommand = lazyFn('./lib/task-command-router.cjs', 'routeTaskCommand');
const parseNamedArgsOrExit = lazyFn('./lib/command-arg-projection.cjs', 'parseNamedArgsOrExit');
const isFlagToken = lazyFn('./lib/command-arg-projection.cjs', 'isFlagToken');
const cmdGitBaseBranch = lazyFn('./lib/git-base-branch.cjs', 'cmdGitBaseBranch');
const getEffectiveAuthority = lazyFn('./lib/plan-drift-guard.cjs', 'getEffectiveAuthority');
const classifyDriftSeverity = lazyFn('./lib/plan-drift-guard.cjs', 'classifyDriftSeverity');
const comparePhaseStatus = lazyFn('./lib/plan-drift-guard.cjs', 'comparePhaseStatus');
const positionalWords = lazyFn('./lib/command-arg-projection.cjs', 'positionalWords');

// ─── Bridge collapsed (Phase 4) ────────────────────────────────────────────────
// Non-family commands now run through their CJS handlers directly. Keep the
// helper contract so existing call sites remain unchanged during the phase
// sequence; it always returns false so callers fall through to CJS.

/**
 * Retired bridge-era shim for non-family dispatch.
 *
 * Always returns false so command handlers continue down the CJS path.
 * Kept only to avoid churn while legacy call sites are being deleted.
 *
 * @param {object} opts
 * @param {string} opts.registryCommand - legacy bridge placeholder
 * @param {string[]} opts.registryArgs - legacy bridge placeholder
 * @param {string} opts.legacyCommand - original gsd-tools command name
 * @param {string[]} opts.legacyArgs - original args
 * @param {string} opts.cwd - project dir
 * @param {boolean} opts.raw - raw output mode
 * @param {Function} opts.error - error reporter
 * @param {Function} opts.output - output emitter (output)
 */
function _dispatchNonFamily({ registryCommand, registryArgs, legacyCommand, legacyArgs, cwd, raw, error, output }) {
  void registryCommand;
  void registryArgs;
  void legacyCommand;
  void legacyArgs;
  void cwd;
  void raw;
  void error;
  void output;
  return false;
}

// ─── ADR-959: Capability Command Dispatch ─────────────────────────────────────

/**
 * Dispatch a command via the capability registry's commandFamilies index.
 *
 * Consulted in the `default` case of `runCommand` BEFORE the unknown-command
 * error is emitted. Returns:
 *   true  — command was "consumed" (found in registry, or a dispatch error was
 *            emitted); "Unknown command" is suppressed in all consumed cases.
 *   false — command not found in the registry (including prototype-pollution
 *            guard hits and missing/empty commandFamilies); caller falls through
 *            to the existing unknown-command error path.
 * Behavior-preserving when commandFamilies is empty ({}).
 *
 * Injectable for tests:
 * - `registry` defaults to require('./lib/capability-registry.cjs')
 * - `requireModule` defaults to a confinement-checked loader that resolves the
 *   module path relative to bin/lib/ and asserts it stays within that directory
 *   before requiring — defense-in-depth against corrupted/hand-edited registry entries.
 *
 * @param {object}   opts
 * @param {string}   opts.command        The command name (top-level gsd-tools command)
 * @param {string[]} opts.args           Remaining args passed to the router
 * @param {string}   opts.cwd            Project working directory
 * @param {boolean}  opts.raw            Raw output mode flag
 * @param {Function} opts.error          Error reporter (io.error)
 * @param {object}   [opts.registry]     Injectable registry (for tests)
 * @param {Function} [opts.requireModule] Injectable module loader (for tests)
 * @returns {boolean | Promise<true>} true if the command was dispatched, false otherwise;
 *   a promise of true when the router is one its module declares in `asyncRouters` and it
 *   returned a promise (#6332)
 */
function dispatchCapabilityCommand({ command, args, cwd, raw, error, registry, requireModule, ctx }) {
  // Prototype-pollution guard: reject reserved property names as command keys
  if (command === '__proto__' || command === 'constructor' || command === 'prototype') {
    return false;
  }

  // Resolve defaults (injectable for tests)
  const reg = registry !== undefined ? registry : require('./lib/capability-registry.cjs');

  // Default requireModule: confined to bin/lib/ — validate the module name is a
  // safe bare .cjs basename (no path separators, no directory traversal), then
  // resolve and assert confinement, then require the RESOLVED absolute path so
  // the checked representation and the required representation are identical.
  const libDir = path.join(__dirname, 'lib');
  const defaultRequireModule = function (m) {
    // Step 1: validate m is a bare .cjs basename — same conservative pattern the
    // generator uses. Rejects any value with path separators (/, \, ..) or
    // missing the .cjs extension before we even touch the filesystem.
    if (typeof m !== 'string' || !/^[A-Za-z0-9._-]+\.cjs$/.test(m)) {
      throw new Error('capability module must be a bare .cjs basename: ' + JSON.stringify(m));
    }
    // Step 2: confinement check — belt-and-suspenders even after the basename
    // validation above. Resolved path must be inside libDir (not equal to it,
    // and must start with libDir + sep so "libDir-suffix" can't sneak through).
    const { tryWithinRootLexical } = require('./lib/security.cjs');
    const resolved = tryWithinRootLexical(m, libDir);
    if (resolved === null || resolved === path.resolve(libDir)) {
      throw new Error('capability module path escapes bin/lib/: ' + JSON.stringify(m));
    }
    // Step 3: require the resolved absolute path — the SAME representation that
    // was checked above, not the concatenated './lib/' + m string.
    return require(resolved);
  };
  const loadModule = requireModule !== undefined ? requireModule : defaultRequireModule;

  // Look up the command family in the registry
  const families = reg && reg.commandFamilies;
  if (!families || typeof families !== 'object') return false;

  const entry = families[command];
  if (!entry || typeof entry !== 'object') return false;

  // Resolve and call the router
  let mod;
  try {
    mod = loadModule(entry.module);
  } catch (_) {
    // Module not found, load error, or confinement violation — surface a
    // diagnostic and return true (consumed) so "Unknown command" is suppressed.
    error('capability command "' + command + '" module "' + entry.module + '" failed to load');
    return true; // consumed — don't emit "Unknown command"
  }

  // Own-property guard: prevent invoking inherited prototype methods
  // (constructor, toString, hasOwnProperty, etc.) as a router when the registry
  // entry names one of those. Must come before the typeof check.
  if (!mod || !Object.prototype.hasOwnProperty.call(mod, entry.router)) {
    error('capability command "' + command + '" router "' + entry.router + '" is not an own export of module "' + entry.module + '"');
    return true; // consumed — don't emit "Unknown command"
  }
  const fn = mod[entry.router];
  if (typeof fn !== 'function') {
    // Router export not found — surface a diagnostic and return true (consumed)
    // so "Unknown command" is suppressed.
    error('capability command "' + command + '" router "' + entry.router + '" is not a function in module "' + entry.module + '"');
    return true; // consumed — don't emit "Unknown command"
  }

  // #6332: a first-party router its own module declares asynchronous is
  // waited for. #6333: a synchronous call (runCliSync) refuses it here, before
  // it runs, so no work is started that the call would not see the end of.
  const declaredAsync = Object.prototype.hasOwnProperty.call(mod, 'asyncRouters')
    && Array.isArray(mod.asyncRouters) && mod.asyncRouters.includes(entry.router);
  refuseAsyncInSyncCall(command, declaredAsync);

  let _result;
  try {
    // `ctx` (#6879): the ProjectContext main() resolved once; a router that runs git reads it, the rest ignore it.
    _result = fn({ args, cwd, raw, error, ctx });
  } catch (e) {
    if (e instanceof ExitError) throw e; // intentional structured error from the router (honors --json-errors) — propagate untouched
    if (isVerificationStatusError(e) || isLockUnavailableError(e)) throw e; // #5118, #7517: translated by main()
    error(
      'capability command "' + command + '" router "' + entry.router + '" in module "' + entry.module + '" threw: ' + (e && e.message ? e.message : String(e)),
      ERROR_REASON.SDK_FAIL_FAST,
    );
  }
  if (_result && typeof _result.then === 'function') {
    // The caller gets a promise of `true` and main() waits for it, so an
    // in-process call (runCli) ends when the command has, as the binary does.
    if (declaredAsync) return _result.then(() => true);
    error(
      'capability command "' + command + '" router "' + entry.router + '" in module "' + entry.module + '" must be synchronous (returned a Promise); async capability routers are not supported.',
      ERROR_REASON.SDK_FAIL_FAST,
    );
  }
  return true;
}

/**
 * Require a THIRD-PARTY capability's router module from its install root, confined to that root.
 * The module name must be a bare `.cjs` basename (same conservative pattern the generator enforces).
 * The install root is realpath-resolved (defeating symlinked path components) and the resolved
 * module must live strictly inside it; the module file is then realpath-checked so a symlinked file
 * cannot escape the root either. ADR-1244 Phase 5 (D7).
 *
 * @param {string} installRoot Absolute install-root dir of the owning capability
 * @param {string} m           Bare `.cjs` module basename from the capability manifest
 * @returns {*} the required module
 */
function defaultRequireFromInstallRoot(installRoot, m) {
  if (typeof m !== 'string' || !/^[A-Za-z0-9._-]+\.cjs$/.test(m)) {
    throw new Error('capability module must be a bare .cjs basename: ' + JSON.stringify(m));
  }
  const { tryWithinRoot, tryWithinRootLexical, PathAcceptance } = require('./lib/security.cjs');
  // Lexical containment check: a symlinked ancestor can't widen confinement.
  const lexical = tryWithinRootLexical(m, installRoot);
  if (lexical === null || lexical === path.resolve(installRoot)) {
    throw new Error('capability module path escapes its install root: ' + JSON.stringify(m));
  }
  // Realpath/symlink check: the module file itself must not be a symlink
  // pointing outside the root.
  const real = tryWithinRoot(m, installRoot, PathAcceptance.RelativeOnly);
  if (real === null) {
    throw new Error('capability module resolves outside its install root (symlink): ' + JSON.stringify(m));
  }
  return require(real);
}

/**
 * Dispatch a THIRD-PARTY (installed overlay) capability command family — ADR-1244 Phase 5 (D7).
 * This is where third-party code executes, so it is doubly gated:
 *   - CONSENT: `loadRegistry({ includeInstalled })` excludes `_pending` (unconsented) capabilities,
 *     and only third-party caps that declared `commands` appear in `_overlay.commandRoots`. A capId
 *     absent from `commandRoots` is first-party (handled by dispatchCapabilityCommand) or not an
 *     installed overlay — we fall through.
 *   - CONFINEMENT: the router module is `require()`'d FROM the capability's install root, confined to
 *     that root (basename validation + realpath containment), so a manifest can never reach code
 *     outside its own bundle.
 * Returns true when consumed (suppress "Unknown command"), false to fall through.
 *
 * @param {object} opts
 * @param {Function} [opts.loadRegistry]  Injectable overlay loader (for tests)
 * @param {Function} [opts.requireModule] Injectable (installRoot, module) loader (for tests)
 */
function dispatchOverlayCapabilityCommand({ command, args, cwd, raw, error, loadRegistry, requireModule }) {
  if (command === '__proto__' || command === 'constructor' || command === 'prototype') {
    return false;
  }

  let reg;
  try {
    const load = loadRegistry !== undefined ? loadRegistry : require('./lib/capability-loader.cjs').loadRegistry;
    reg = load({ includeInstalled: true, cwd });
  } catch (_) {
    return false; // overlay load failed — fall through to "Unknown command"
  }

  const families = reg && reg.commandFamilies;
  const commandRoots = reg && reg._overlay && reg._overlay.commandRoots;
  if (!families || typeof families !== 'object' || !commandRoots || typeof commandRoots !== 'object') {
    return false; // no installed overlay command families
  }

  const entry = families[command];
  if (!entry || typeof entry !== 'object') return false;

  // Only THIRD-PARTY overlay caps are dispatched here. A capId present in commandRoots is an
  // accepted, committed (consented) overlay cap; a capId absent is first-party or not an overlay.
  const capId = entry.capId;
  if (typeof capId !== 'string' || !Object.prototype.hasOwnProperty.call(commandRoots, capId)) {
    return false;
  }
  const installRoot = commandRoots[capId];
  if (typeof installRoot !== 'string' || !installRoot) return false;

  const loadModule = requireModule !== undefined ? requireModule : defaultRequireFromInstallRoot;
  let mod;
  try {
    mod = loadModule(installRoot, entry.module);
  } catch (_) {
    error('capability command "' + command + '" module "' + entry.module + '" failed to load from its install root');
    return true; // consumed — don't emit "Unknown command"
  }

  if (!mod || !Object.prototype.hasOwnProperty.call(mod, entry.router)) {
    error('capability command "' + command + '" router "' + entry.router + '" is not an own export of module "' + entry.module + '"');
    return true;
  }
  const fn = mod[entry.router];
  if (typeof fn !== 'function') {
    error('capability command "' + command + '" router "' + entry.router + '" is not a function in module "' + entry.module + '"');
    return true;
  }

  let _result;
  try {
    _result = fn({ args, cwd, raw, error });
  } catch (e) {
    if (e instanceof ExitError) throw e;
    if (isVerificationStatusError(e) || isLockUnavailableError(e)) throw e; // #5118, #7517: translated by main()
    error(
      'capability command "' + command + '" router "' + entry.router + '" in module "' + entry.module + '" threw: ' + (e && e.message ? e.message : String(e)),
      ERROR_REASON.SDK_FAIL_FAST,
    );
  }
  if (_result && typeof _result.then === 'function') {
    error(
      'capability command "' + command + '" router "' + entry.router + '" in module "' + entry.module + '" must be synchronous (returned a Promise); async capability routers are not supported.',
      ERROR_REASON.SDK_FAIL_FAST,
    );
  }
  return true;
}

// ─── ADR-2346 (epic #2345): host dispatch table ───────────────────────────────
// Layer-2 of the two-layer dispatch. Core, non-capability host commands live
// here — NOT in the capability registry (ADR-959's commandFamilies is reserved
// for toggleable feature capabilities: graphify/audit/intel). A host command
// like `state` is core, non-toggleable, carries no tier/activationKey, so it
// cannot be a capability. Each entry maps a top-level command to its standard
// `route*Command` router (the same routers the hardcoded `case` arms called).
// Consulted in runCommand's `default` case, after capability + overlay
// dispatch, before the unknown-command error. A migrated command's `case` arm
// is removed at cutover so it reaches here; an unmigrated command still hits
  // its `case` (collision structurally impossible, same property as ADR-959).

  // ─── ADR-2346 P3: resolve/git/config/research host routers ────────────────
  // Each body was relocated VERBATIM from its `case` arm (cutover: the arm is
  // removed so dispatch reaches HOST_COMMAND_ROUTERS). Closures over module-
  // scope libs (commands/config/output/error/_dispatchNonFamily) are preserved;
  // only per-dispatch values (args/cwd/raw/defaultValue/workstreamContext)
  // arrive via the destructured context.

  function routeResolveModel({ args, cwd, raw, ctx }) {
    const spec = specFor('resolve-model');
    const parsed = parseNamedArgsOrExit(args, spec, error);
    // A repeated value flag (--fallback-agent) has no defined winner (the parser keeps the first), so it is a usage error (#6213).
    for (const flag of spec.valueFlags ?? []) {
      if (args.filter((token) => token === `--${flag}`).length > 1) error(`Duplicate --${flag}: pass it once`, ERROR_REASON.USAGE);
    }
    // The agent type is the one free word, whichever side of --fallback-agent it sits on (#6213).
    const positionals = positionalWords(args, spec);
    if (positionals.length > 1) error('resolve-model takes one agent type', ERROR_REASON.USAGE);
    commands.cmdResolveModel(ctx, positionals[0], raw, parsed['fallback-agent'] ?? undefined);
  }

  function routeResolveGranularity({ args, cwd, raw, ctx }) {
    const spec = specFor('resolve-granularity');
    const parsed = parseNamedArgsOrExit(args, spec, error);
    // The phase-type positional may sit before or after --granularity: it is the first
    // non-flag token that is not the value --granularity consumed.
    const [positional] = positionalWords(args, spec);
    commands.cmdResolveGranularity(ctx, positional, raw, parsed.granularity ?? undefined);
  }

  function routeResolveExecution({ args, cwd, raw, ctx }) {
    const spec = specFor('resolve-execution');
    const parsed = parseNamedArgsOrExit(args, spec, error);
    // #2296: the valid classes come from the classifier's own frozen enum, so
    // this validator can never drift from what `agent classify-failure` emits.
    const validFailureClasses = Object.values(agentCommandRouter.AGENT_FAILURE_CLASSES);
    const failureClass = parsed['failure-class'] ?? undefined;
    if (failureClass !== undefined && !validFailureClasses.includes(failureClass)) {
      error(
        `--failure-class must be one of: ${validFailureClasses.join(', ')}`,
        ERROR_REASON.USAGE,
      );
    }
    const fastMode = parsed['fast-mode'];
    const fastModeOverride = fastMode === 'true' ? true : fastMode === 'false' ? false : undefined;
    let attempt;
    if (parsed.attempt !== null) {
      attempt = parseInt(parsed.attempt, 10);
      if (!Number.isInteger(attempt) || attempt < 0) error('--attempt requires a non-negative integer', ERROR_REASON.USAGE);
    }
    const positionals = positionalWords(args, spec);
    if (positionals.length === 0) error('agent-type required', ERROR_REASON.USAGE);
    if (positionals.length > 1) error(`resolve-execution requires exactly one agent-type argument; got: ${positionals.join(', ')}`, ERROR_REASON.USAGE);
    const agentTypeArg = positionals[0];
    commands.cmdResolveExecution(ctx, agentTypeArg, raw, {
      effortOverride: parsed.effort ?? undefined,
      fastModeOverride,
      attempt,
      failureClass,
      host: parsed.host ?? undefined,
    });
  }

  function routeGit({ args, cwd, raw, ctx, workstreamContext }) {
    const subcommand = args[1];
    if (subcommand === 'base-branch') {
      cmdGitBaseBranch(ctx, args.slice(2));
      return;
    }
    if (subcommand !== 'work-branch' && subcommand !== 'commit-changes' && subcommand !== 'commit-plan') {
      error(
        `Unknown git subcommand: ${printableArg(String(subcommand || '(none)'))}. Available: base-branch, work-branch, commit-changes, commit-plan`,
        ERROR_REASON.SDK_UNKNOWN_COMMAND,
      );
      return;
    }
    // #7888
    const parsed = parseNamedArgsOrExit(args, specFor(`git.${subcommand}`), error);
    const word = args[2] && !args[2].startsWith('--') ? args[2] : '';
    const git = require('./lib/git-base-branch.cjs');
    const config = () => require('./lib/config-loader.cjs').loadConfig(ctx, { persist: false });
    // #7888: git would run in the checkout of the shell, and it can answer there from another repository.
    const { otherCheckout, silentCheckout, silentListedRepositories, silentText, subReposProblem } = require('./lib/gate-evaluation-scope.cjs');
    // Without the list, no folder of the shell can be told from another.
    const problem = subReposProblem(ctx);
    if (problem !== null) error(`planning.sub_repos cannot be read: ${printableArg(problem)}, so git did nothing`, ERROR_REASON.USAGE);
    const silent = silentCheckout(ctx);
    if (silent !== null) error(`${silentText([silent], formatDiagnosticToken)}, so git did nothing`, ERROR_REASON.USAGE);
    // In a repository that is not of the project the verb acts all the same, and the answer names the folder.
    const other = otherCheckout(ctx);
    // A commit takes no file of a listed sub-repo that does not answer into another repository.
    const silentFolders = () => silentListedRepositories(ctx).map((repo) => ({
      realPath: repo.realPath,
      message: `${silentText([repo], formatDiagnosticToken)}, and this commit holds files of it, so git did nothing`,
    }));
    let step;
    if (subcommand === 'work-branch') {
      if (!word) error('Usage: git work-branch <branch>', ERROR_REASON.USAGE);
      // A new run helps only when the name is the one that the run records, not one typed beside --run.
      step = git.switchToWorkBranch(ctx, word, { ofRun: word === workstreamContext?.run?.record.steps.branch_name });
    } else if (subcommand === 'commit-changes') {
      if (!word) error('Usage: git commit-changes <message>', ERROR_REASON.USAGE);
      const { planningRoot } = require('./lib/planning-workspace.cjs');
      const real = (target) => { try { return require('fs').realpathSync.native(target); } catch { return target; } };
      const planning = planningRoot(ctx);
      step = git.commitAllChanges(ctx, word, {
        commitDocs: config().commit_docs !== false,
        planningPath: path.relative(real(ctx.worktreeRoot), real(planning)) || '.planning',
        // The path as the checkout names it, which differs when it is or goes through a link.
        linkedPath: path.relative(real(ctx.worktreeRoot), path.join(real(path.dirname(planning)), path.basename(planning))),
        silent: silentFolders(),
      });
    } else {
      if (!word || !parsed.plan) error('Usage: git commit-plan <message> --plan <path> [--also <path>]...', ERROR_REASON.USAGE);
      step = git.commitPlanFiles(ctx, word, parsed.plan, parsed.also || [], {
        commitDocs: config().commit_docs !== false,
        skipHooks: skipsWorktreeHooks(ctx),
        silent: silentFolders(),
      });
    }
    if (!step.ok) error(step.message, step.reason);
    output(other === null ? step.value : { ...step.value, folder: other.realPath }, raw);
  }

  /** `workflow.worktree_skip_hooks` as `config-get` reads it: the config of the active scope, strictly true. */
  function skipsWorktreeHooks(ctx) {
    const { resolveConfigValue } = require('./lib/config-value-resolver.cjs');
    const { value } = resolveConfigValue('workflow.worktree_skip_hooks', { cwd: ctx.projectRoot, allowUndeclared: true });
    return value === true || value === 'true';
  }

  function routeConfigEnsureSection({ args, cwd, raw, ctx }) {
    parseNamedArgsOrExit(args, specFor('config-ensure-section'), error);
    const handled = _dispatchNonFamily({
      registryCommand: 'config-ensure-section',
      registryArgs: args.slice(1),
      legacyCommand: 'config-ensure-section',
      legacyArgs: args.slice(1),
      cwd,
      raw,
      error,
      output: output,
    });
    if (!handled) config.cmdConfigEnsureSection(ctx, raw);
  }

  function routeConfigSet({ args, cwd, raw, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('config-set'), error);
    const handled = _dispatchNonFamily({
      registryCommand: 'config-set',
      registryArgs: args.slice(1),
      legacyCommand: 'config-set',
      legacyArgs: args.slice(1),
      cwd,
      raw,
      error,
      output: output,
    });
    if (!handled) config.cmdConfigSet(ctx, args[1], args[2], raw, { dryRun: parsed['dry-run'] });
  }

  function routeConfigSetModelProfile({ args, cwd, raw, ctx }) {
    // The seam starts after the owned profile slot; refuse flag-shaped profiles too.
    if (typeof args[1] === 'string' && args[1].startsWith('-')) {
      error(`Unknown flag for ${args[0]}: ${args[1]}`, ERROR_REASON.USAGE);
    }
    parseNamedArgsOrExit(args, specFor('config-set-model-profile'), error);
    const handled = _dispatchNonFamily({
      registryCommand: 'config-set-model-profile',
      registryArgs: args.slice(1),
      legacyCommand: 'config-set-model-profile',
      legacyArgs: args.slice(1),
      cwd,
      raw,
      error,
      output: output,
    });
    if (!handled) config.cmdConfigSetModelProfile(ctx, args[1], raw);
  }

  function routeConfigGet({ args, cwd, raw, defaultValue, workstreamContext, ctx }) {
    // #7417: `--all` prints the whole config with the search API keys masked. It takes no key and no default.
    if (parseNamedArgsOrExit(args, specFor('config-get'), error).all) {
      if (args.length !== 2 || defaultValue !== undefined) {
        error('Usage: config-get --all (takes no key and no --default)', ERROR_REASON.USAGE);
      }
      config.cmdConfigGetAll(ctx, raw, workstreamContext);
      return;
    }
    const configGetSdkArgs = defaultValue !== undefined
      ? [args[1], '--default', defaultValue]
      : args.slice(1);
    const handled = _dispatchNonFamily({
      registryCommand: 'config-get',
      registryArgs: configGetSdkArgs,
      legacyCommand: 'config-get',
      legacyArgs: args.slice(1),
      cwd,
      raw,
      error,
      output: output,
    });
    if (!handled) config.cmdConfigGet(ctx, args[1], raw, defaultValue);
  }

  function routeConfigNewProject({ args, cwd, raw, ctx }) {
    // A flag is a dash followed by a letter (`-x`, `--force`); `-1` is a negative-number JSON argument.
    // The spec's rejectShortFlags/unknownFlagMessage refuse both forms with today's wording (#5268 pins both).
    const parsed = parseNamedArgsOrExit(args, specFor('config-new-project'), error);
    const handled = _dispatchNonFamily({
      registryCommand: 'config-new-project',
      registryArgs: args.slice(1),
      legacyCommand: 'config-new-project',
      legacyArgs: args.slice(1),
      cwd,
      raw,
      error,
      output: output,
    });
    if (handled) return;
    // #5268: this verb's flag surface is closed, as `todo complete`'s is
    // (#4096). `--dry-run` is the only flag (declared in the CLI surface registry),
    // and any OTHER flag fails loudly in the seam instead of being silently
    // ignored: an accepted-but-ignored `--dry-run` wrote the config it was meant
    // to preview. The choices JSON is the one positional argument, wherever the
    // flag sits (the spec's freePositionals), and a second one is refused for the
    // same reason. `-1` is a (negative-number) JSON argument, refused below as
    // choices that are not an object, not a flag.
    const positionals = args.slice(1).filter((a) => !isFlagToken(a));
    if (positionals.length > 1) {
      error(`Unexpected argument for config-new-project: ${positionals[1]}. Usage: config-new-project [choices-json] [--dry-run]`, ERROR_REASON.USAGE);
    }
    config.cmdConfigNewProject(ctx, positionals[0], raw, { dryRun: parsed['dry-run'] });
  }

  // #5681: merge the chosen settings into the global defaults store. One JSON
  // positional, no flags — the settings workflow is the only caller.
  function routeConfigSaveDefaults({ args, raw, ctx }) {
    parseNamedArgsOrExit(args, specFor('config-save-defaults'), error);
    if (args[1] === undefined) {
      error('Usage: config-save-defaults <settings-json>', ERROR_REASON.USAGE);
    }
    config.cmdConfigSaveDefaults(ctx, args[1], raw);
  }

  function routeConfigPath({ args, cwd, raw, workstreamContext, ctx }) {
    parseNamedArgsOrExit(args, specFor('config-path'), error);
    config.cmdConfigPath(ctx, raw, workstreamContext);
  }

  async function routeMigrateConfig({ args, cwd, raw, ctx }) {
    parseNamedArgsOrExit(args, specFor('migrate-config'), error);
    await config.cmdMigrateConfig(ctx, raw);
  }

  function routeResearchStore({ args, cwd, raw, ctx }) {
    const subcommand = args[1];
    if (subcommand !== 'get' && subcommand !== 'put') {
      error('Unknown research-store subcommand. Available: get, put', ERROR_REASON.SDK_UNKNOWN_COMMAND);
      return;
    }
    const parsed = parseNamedArgsOrExit(args, specFor(`research-store.${subcommand}`), error);
    const researchStore = require('./lib/research-store.cjs');
    const homeDir = process.env.HOME || require('os').homedir();
    if (subcommand === 'get') {
      const key = args[2];
      if (!key || key.startsWith('--')) {
        error('Usage: gsd-tools research-store get <key> [--kind <k>]', ERROR_REASON.USAGE);
      }
      if (!researchStore.isValidResearchKey(key)) {
        error('research-store: <key> must be a 64-char sha256 hex (use research-plan to obtain keys)', ERROR_REASON.USAGE);
      }
      const result = researchStore.getResearch(ctx, key, { homeDir });
      output(result, raw);
    } else {
      const key = args[2];
      if (!key || key.startsWith('--')) {
        error('Usage: gsd-tools research-store put <key> --content <str> --source <s> --provider <p> --confidence <c> --kind <k>', ERROR_REASON.USAGE);
      }
      if (!researchStore.isValidResearchKey(key)) {
        error('research-store: <key> must be a 64-char sha256 hex (use research-plan to obtain keys)', ERROR_REASON.USAGE);
      }
      const { content, source, provider, confidence, kind } = parsed;
      const entry = researchStore.putResearch(ctx, key, { content, source, provider, confidence, kind }, { homeDir });
      output(entry, raw);
    }
  }

  function routeResearchPlan({ args, cwd, raw, ctx }) {
    const { input: inputPath } = parseNamedArgsOrExit(args, specFor('research-plan'), error);
    const researchProvider = require('./lib/research-provider.cjs');
    let planInput;
    try {
      const raw_ = fs.readFileSync(path.resolve(inputPath), 'utf8');
      planInput = JSON.parse(raw_);
    } catch (readErr) {
      error(`research-plan: cannot read/parse --input file: ${inputPath}`, ERROR_REASON.USAGE);
    }
    if (planInput === null || typeof planInput !== 'object' || Array.isArray(planInput)) {
      error('research-plan: --input must be an object with a questions array', ERROR_REASON.USAGE);
    }
    if (!Array.isArray(planInput.questions)) {
      error('research-plan: --input must be an object with a questions array', ERROR_REASON.USAGE);
    }
    const { ecosystem = '', config: planConfig = {}, questions } = planInput;
    const homeDir = process.env.HOME || require('os').homedir();
    const plan = researchProvider.planResearch({ questions, ecosystem, config: planConfig, ctx, homeDir });
    output(plan, raw);
  }

  // ─── ADR-2346 P4: leaf host routers (all remaining commands) ───────────
  // Each body relocated verbatim from its `case` arm; inner break; → return;.

  function routeAgent({ args, cwd, raw, error }) {
    routeAgentCommand({ args, raw });
  }

  function routeSmartEntry({ args, raw, error, ctx }) {
    smartEntryMod.runSmartEntry(ctx, args, raw);
  }

  function routeCheck({ args, cwd, raw, error, ctx, workstreamContext }) {
    if (args[1] === 'dispatch-gate') {
      const quickRefusal = require('./lib/gate-args.cjs').quickFlagRefusal(args[1], args);
      if (quickRefusal !== null) error(quickRefusal, ERROR_REASON.USAGE);
      routeDispatchGate({ args, cwd, raw, ctx });
      return;
    }
    routeCheckCommand({ args, raw, ctx, runValues: workstreamContext?.run?.record.values });
  }

  function routeFindPhase({ args, cwd, raw, error, ctx }) {
    // #6978: `--milestone <version>` scopes the lookup; cmdFindPhase validates the value.
    const { milestone } = parseNamedArgsOrExit(args, specFor('find-phase'), error);
    // Phase 6 (#3575): dispatch via SDK executeForCjs when available.
          // SDK handler: findPhase in sdk/src/query/phase.ts.
          const handled = _dispatchNonFamily({
            registryCommand: 'find-phase',
            registryArgs: args.slice(1),
            legacyCommand: 'find-phase',
            legacyArgs: args.slice(1),
            cwd,
            raw,
            error,
            output: output,
          });
          if (!handled) phase.cmdFindPhase(ctx, args[1], raw, { milestone });
  }

  /**
   * #4906 Phase 5 (issue #4661, absorbed from the original bug report):
   * `gsd-tools.cjs query select-revert-commits --phase <id>|--plan <id>
   * --range <git-revision-range>`.
   *
   * Replaces the two `git log --oneline | grep -E ...` pipelines
   * `gsd-core/workflows/undo.md` used to run for `/gsd:undo --phase`/`--plan`
   * selection. `--range` is the ALREADY-COMPUTED `$UNDO_RANGE` the workflow's
   * own phase-directory anchor logic derives — this subcommand changes only
   * the subject-matching step, never the ranging behavior.
   *
   * Validates `--phase`/`--range <id>` via `validatePhaseNumber`
   * (src/security.cts) BEFORE running any git command — an invalid id is
   * refused here, never reaching git or the selection regex (closes bug
   * class 1 of #4661 by construction). A `--plan NN-MM` id is two
   * phase-number-shaped segments joined by the FIRST `-`: `validatePhaseNumber`'s
   * bracket-style alternative requires a leading letter, so a plain numeric
   * plan id never matches it whole — each segment is validated on its own
   * instead of forking a second grammar.
   *
   * Selection itself is delegated to `selectCommitsByDeclaredScope`
   * (src/undo-commit-selection.cts), which parses each commit subject
   * through the SAME anchored conventional-commit header regex the
   * changelog/PR-title gate uses and compares the declared scope to the
   * validated id by exact string equality — no regex is ever built from
   * user input.
   *
   * Output: JSON `{selected, classified}` by default; with `--raw`, one
   * `<full-sha> <subject>` line per selected commit (preserves the visual
   * shape `git log --oneline` produced, so the workflow's downstream
   * confirm-screen display, >50 truncation count, and `git revert
   * --no-commit` loop over COMMITS are unchanged).
   */
  function routeSelectRevertCommits({ args, cwd, raw, error, invokingCwd }) {
    // #4906/#4465 review fix: `cwd` here is the resolved project root (`ctx.projectRoot`),
    // which in a linked worktree with no local `.planning/` is the MAIN worktree root —
    // correct for a router that reads `.planning/`, e.g. `find-phase`, but wrong for this one. This
    // command reads NO `.planning/` content — it only runs `git log` — and
    // that git operation must see the CALLER's own worktree: its HEAD, its
    // branch, its reachable commit range. Using the project root `cwd` instead
    // silently resolves `--range` against a DIFFERENT repository checkout
    // (reproduced: from a linked worktree with no local `.planning/`, a
    // `--range HEAD~3..HEAD` that succeeds when run directly in that
    // worktree fails with "ambiguous argument" through this command,
    // because it silently ran against main's shorter HEAD instead —
    // tests/undo-commit-selection-4465.test.cjs, "linked worktree: the main
    // worktree's planning is the same repository, and is not refused").
    // `invokingCwd` (threaded from main() through dispatchHostCommand) is
    // the raw invoking directory; falling back to `cwd` keeps direct callers that
    // omit it (e.g. `dispatchHostCommand` invoked without the new field)
    // working exactly as before rather than crashing on `undefined`.
    const gitCwd = invokingCwd || cwd;
    const { validatePhaseNumber } = require('./lib/security.cjs');
    const { normalizePhaseName } = require('./lib/phase-id.cjs');
    const { selectCommitsByDeclaredScope } = require('./lib/undo-commit-selection.cjs');
    const { execGit } = require('./lib/shell-command-projection.cjs');

    // #4906 Phase 5 review fix: the RETIRED phase-mode grep's `0*` prefix
    // (`\(0*${TARGET_PHASE}(-[0-9]+)?\):`) tolerated an UNPADDED user-supplied
    // phase number against a zero-padded commit scope — `--phase 3` matched
    // `feat(03-01): ...` because `0*3` matches the literal text `03`.
    // `selectCommitsByDeclaredScope` compares by exact string equality, and
    // `gsd-core/workflows/undo.md`'s parse_arguments step passes `TARGET_PHASE`
    // through with NO normalization, so without this, `--phase 3` would
    // silently select nothing against real (zero-padded) commit scopes — a
    // behavior regression, not just a documented known-limit. Zero-pad via
    // `normalizePhaseName` (src/phase-id.cts), the canonical owner of this
    // exact operation (confirmed: `normalizePhaseName('3') === '03'`).
    //
    // GUARDED to digit-first ids only: `normalizePhaseName` also runs
    // `stripProjectCodePrefix`, which strips a leading `LETTERS-`-shaped
    // prefix UNCONDITIONALLY — `normalizePhaseName('PROJ-42') === '42'`,
    // discarding the "PROJ-" entirely (confirmed by direct call). That is
    // exactly the shape `validatePhaseNumber`'s bracket-style alternative
    // legitimately accepts as a phase id in ITS OWN right (`PROJ-42`,
    // `AUTH-101` — see tests/security.test.cjs). Running a letter-first id
    // through it would silently widen the match (a wildcard-style
    // over-match reintroducing bug classes 1/2). The old grep's `0*` was
    // never meaningful for a letter-first target anyway — `0*` before a
    // non-'0' character matches zero repetitions, a no-op — so a
    // letter-first id needs neither padding nor this normalization.
    // `PROJECT_CODE_PREFIX_STRIP_RE_I` (`src/phase-id.cts:33`) itself
    // requires `^[A-Z]`, so it can never fire on a digit-first id — the
    // guard below is therefore exactly the safe/unsafe boundary.
    const normalizePaddedPhase = (id) => (/^\d/.test(id) ? normalizePhaseName(id) : id);

    // `--range` is a required flag of the spec, so the seam refuses a missing one.
    const parsed = parseNamedArgsOrExit(args, specFor('select-revert-commits'), error);
    const rawPhase = parsed.phase;
    const rawPlan = parsed.plan;
    const range = parsed.range;

    if ((rawPhase && rawPlan) || (!rawPhase && !rawPlan)) {
      error('select-revert-commits requires exactly one of --phase <id> or --plan <id>', ERROR_REASON.USAGE);
      return;
    }
    // Belt-and-suspenders alongside the --end-of-options guard below (mirrors
    // src/git-base-branch.cts's isSafeRevisionRef posture for the same class
    // of argument): refuse an option-shaped range before it ever reaches git.
    if (typeof range !== 'string' || range.startsWith('-')) {
      error(`Invalid --range: ${JSON.stringify(range)}`, ERROR_REASON.USAGE);
      return;
    }

    let mode;
    let normalizedId;
    if (rawPhase) {
      mode = 'phase';
      const check = validatePhaseNumber(rawPhase);
      if (!check.valid) {
        error(`Invalid --phase: ${check.error}`, ERROR_REASON.USAGE);
        return;
      }
      normalizedId = normalizePaddedPhase(check.normalized);
    } else {
      mode = 'plan';
      // Split on the FIRST `-` only, giving exactly two segments (phase,
      // plan). This is deliberately NOT a general N-segment composite-id
      // parser: checked against docs/reference/plan-md.md (frontmatter
      // `plan` field + `.planning/phases/<NN>-<slug>/<NN>-<PP>-PLAN.md`
      // layout) and every `--plan` usage in gsd-core/workflows/*.md, the only
      // plan-id shape this repo documents or emits is the plain two-segment
      // `NN-MM`. A THREE-segment purely-numeric shape (`NN-MM-PP`) does exist
      // elsewhere in the codebase, but as a MILESTONE-phase-plan composite
      // under the (already-deprecated-forward) `milestone-prefixed`
      // `phase_id_convention` — a different id space than phase-plan, which
      // `docs/adr/612-bracket-phase-id-convention.md:15` itself documents as
      // having "no deterministic parse" once a token carries both a
      // milestone-joined phase AND a plan (the exact ambiguity that
      // motivated bracket's own `[PROJECT.MM] PP-PP` grammar). No function in
      // `src/phase-id.cts` validates the phase-PLAN grammar end-to-end
      // either: `parsePhaseId` explicitly REJECTS a bare `NN-MM` token by
      // design (its own doc comment lists `02-04` as a rejected "ambiguous /
      // bare token"), and `getPhaseDirFromPhaseId`'s N-segment dash grammar
      // is a MILESTONE-phase(-subphase) directory-name constructor — a
      // structurally similar but semantically different id space (first
      // segment = milestone, not phase) whose return value doesn't map back
      // to (phase, plan) anyway. Given no suitable whole-string validator
      // exists and no real usage needs more than two segments, a `NN-MM-PP`
      // id is refused today (see
      // tests/undo-commit-selection.test.cjs "refuses a 3-segment plan id"),
      // not silently mis-parsed — extending this to N segments is a product
      // decision for whichever future issue actually needs it. The same
      // "only the plain two-segment shape is supported" standard applies to
      // a bracket-style PHASE segment here too: `--plan PROJ-42-01` splits
      // on the first `-` into phase segment `PROJ` (no internal dash) and
      // plan segment `42-01`, and `validatePhaseNumber`'s bracket branch
      // requires the internal dash on ITS side (`PROJ-42`, not bare `PROJ`),
      // so the phase segment fails and the whole id is refused — bracket-style
      // ids are supported for `--phase` only, never as a `--plan` segment (no
      // real usage found; see tests/undo-commit-selection.test.cjs "bracket-
      // style phase segment in --plan is refused").
      const dashIdx = rawPlan.indexOf('-');
      if (dashIdx === -1) {
        error(`Invalid --plan: "${rawPlan}" (expected NN-MM)`, ERROR_REASON.USAGE);
        return;
      }
      const phasePart = rawPlan.slice(0, dashIdx);
      const planPart = rawPlan.slice(dashIdx + 1);
      const phaseCheck = validatePhaseNumber(phasePart);
      if (!phaseCheck.valid) {
        error(`Invalid --plan: "${rawPlan}" (phase segment: ${phaseCheck.error})`, ERROR_REASON.USAGE);
        return;
      }
      const planCheck = validatePhaseNumber(planPart);
      if (!planCheck.valid) {
        error(`Invalid --plan: "${rawPlan}" (plan segment: ${planCheck.error})`, ERROR_REASON.USAGE);
        return;
      }
      normalizedId = `${normalizePaddedPhase(phaseCheck.normalized)}-${normalizePaddedPhase(planCheck.normalized)}`;
    }

    const GIT_LOG_TIMEOUT_MS = 15000;
    const gitResult = execGit(
      ['log', '--format=%H%x00%s', '--no-merges', '--no-decorate', '--end-of-options', range],
      { cwd: gitCwd, timeout: GIT_LOG_TIMEOUT_MS },
    );
    if (gitResult.exitCode !== 0) {
      // `execGit` (src/shell-command-projection.cts) exposes `timedOut` on
      // its SpawnResultOutput — thread it through so a hung `git log` reads
      // distinctly from an ordinary non-zero exit with no stderr, which
      // otherwise both surfaced as the same unhelpful "(no stderr)" message.
      const gitFailureDetail = gitResult.timedOut
        ? `git log timed out after ${GIT_LOG_TIMEOUT_MS}ms`
        : `git log failed: ${gitResult.stderr || '(no stderr)'}`;
      error(
        `select-revert-commits: ${gitFailureDetail} for range "${range}"`,
        ERROR_REASON.USAGE,
      );
      return;
    }

    const commits = (gitResult.stdout ? gitResult.stdout.split('\n') : [])
      .filter((line) => line.length > 0)
      .map((line) => {
        const nulIdx = line.indexOf('\0');
        return nulIdx === -1 ? null : { sha: line.slice(0, nulIdx), subject: line.slice(nulIdx + 1) };
      })
      .filter((c) => c !== null);

    const result = selectCommitsByDeclaredScope(commits, normalizedId, mode);
    const rawLines = result.selected.map((c) => `${c.sha} ${c.subject}`).join('\n');
    output(result, raw, rawLines);
  }

  // #6043 (ADR-4908 §3): the one sanctioned source of roots for workflow shell.
  // Prints the ProjectContext the dispatcher resolved once for this process;
  // `--raw` prints the worktree root.
  function routeProjectContext({ args, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('project-context'), error);
    // By name: a field that the context holds for GSD alone does not reach the output.
    const { projectRoot, planningRoot, worktreeRoot, repoRoot, gitCommonDir, isLinkedWorktree, provenance } = ctx;
    output({ projectRoot, planningRoot, worktreeRoot, repoRoot, gitCommonDir, isLinkedWorktree, provenance }, raw, worktreeRoot);
  }

  function routeCommit({ args, cwd, raw, error, ctx, workstreamContext }) {
    const spec = specFor('commit');
          const parsed = parseNamedArgsOrExit(args, spec, error);
          // #4208: `--files` and `--files-removed` are two path lists, each
          // running from its flag to the NEXT LIST FLAG. A boolean flag
          // inside a list (`--files a --amend b`) is skipped, not a
          // terminator: that is what the previous slice-to-end collection
          // did (it filtered `--` tokens and kept everything else), and a
          // list that stopped at any `--` token silently dropped `b`
          // (review of #4253). The previous form could not carry a second
          // list flag at all, which is the only thing that changed.
          // A REPEATED list flag (`--files a --files b`) merges, as the old
          // slice-to-end parse merged it: every occurrence contributes its
          // run, and none of them ends another's silently.
          // The seam's `listFlags` extraction implements exactly that contract.
          const listTokens = new Set(spec.listFlags.map((f) => `--${f}`));
          const firstListFlag = args.findIndex((a, i) => i > 0 && listTokens.has(a));
          // Collect all positional args between command name and first list flag,
          // then join them — handles both quoted ("multi word msg") and
          // unquoted (multi word msg) invocations from different shells
          const head = firstListFlag !== -1 ? args.slice(0, firstListFlag) : args;
          const message = positionalWords(head, spec).join(' ') || undefined;
          // #7888: `--run` commits the records of a run in the project folder, also from a shell in a sub-repo.
          commands.cmdCommit(ctx, message, parsed.files, raw, parsed.amend, parsed['no-verify'], parsed['files-removed'],
            Boolean(workstreamContext?.runId));
  }

  function routeCheckCommit({ args, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('check-commit'), error);
    commands.cmdCheckCommit(ctx, raw);
  }

  function routeCommitDocsGuard({ args, raw, error, ctx }) {
    const subcommand = args[1];
    if (subcommand === 'enable') {
      parseNamedArgsOrExit(args, specFor('commit-docs-guard.enable'), error);
      commands.cmdCommitDocsGuardEnable(ctx, raw);
    } else if (subcommand === 'disable') {
      parseNamedArgsOrExit(args, specFor('commit-docs-guard.disable'), error);
      commands.cmdCommitDocsGuardDisable(ctx, raw);
    } else {
      error('Unknown commit-docs-guard subcommand. Available: enable, disable', ERROR_REASON.SDK_UNKNOWN_COMMAND);
    }
  }

  function routeCommitToSubrepo({ args, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('commit-to-subrepo'), error);
          commands.cmdCommitToSubrepo(ctx, args[1], parsed.files, raw);
  }

  function routePrSubrepo({ args, raw, error, ctx }) {
    // #3884: the commit message is an optional leading positional the caller
          // owns (args[1]); when it is OMITTED, args[1] is itself the first flag
          // (e.g. `--repo`). The spec makes words past the verb free, so a flag's own
          // value is never mistaken for a trailing positional before cmdPrSubrepo's
          // own "commit message required" guard runs.
          const prSubrepoSpec = specFor('pr-subrepo');
          const { repo, branch } = parseNamedArgsOrExit(args, prSubrepoSpec, error);
          // At most the one optional message word may stand outside a flag: a second free word is the same
          // stray positional the strict boundary (2 with a message, else 1) reported.
          const prSubrepoWords = positionalWords(args, prSubrepoSpec);
          const prSubrepoMessageCount = args[1] !== undefined && !isFlagToken(args[1]) ? 1 : 0;
          if (prSubrepoWords.length > prSubrepoMessageCount) {
            error(
              `unexpected positional argument ${formatDiagnosticToken(prSubrepoWords[prSubrepoMessageCount])}`,
              ERROR_REASON.USAGE,
            );
          }
          commands.cmdPrSubrepo(ctx, repo, branch, args[1], raw);
  }

  function routeVerifySummary({ args, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('verify-summary'), error);
    const summaryPath = args[1];
          const checkCount = parsed['check-count'] !== null ? parseInt(parsed['check-count'], 10) : 2;
          verify.cmdVerifySummary(ctx, summaryPath, checkCount, raw);
  }

  function routeTemplate({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          if (subcommand === 'select') {
            parseNamedArgsOrExit(args, specFor('template.select'), error);
            template.cmdTemplateSelect(invokingDirCtx(cwd, ctx), args[2], raw);
          } else if (subcommand === 'fill') {
            const templateType = args[2];
            const { phase, plan, name, type, wave, fields: fieldsRaw } = parseNamedArgsOrExit(args, specFor('template.fill'), error);
            let fields = {};
            if (fieldsRaw) {
              const { safeJsonParse } = require('./lib/security.cjs');
              const result = safeJsonParse(fieldsRaw, { label: '--fields' });
              if (!result.ok) error(result.error);
              fields = result.value;
            }
            template.cmdTemplateFill(invokingDirCtx(cwd, ctx), templateType, {
              phase, plan, name, fields,
              type: type || 'execute',
              wave: wave || '1',
            }, raw);
          } else {
            error('Unknown template subcommand. Available: select, fill', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeTask({ args, raw, error, ctx }) {
    routeTaskCommand({ args, ctx, raw });
  }

  function routeFrontmatter({ args, cwd, raw, error, ctx }) {
    // Phase 6 (#3575): dispatch via SDK executeForCjs when available.
          // SDK handler: sdk/src/query/frontmatter.ts + frontmatter-mutation.ts.
          // CJS fallback: frontmatter.cjs (cooperating sibling).
          const subcommand = args[1];
          const file = args[2];
          const FRONTMATTER_SDK_MAP = {
            get: 'frontmatter.get',
            set: 'frontmatter.set',
            merge: 'frontmatter.merge',
            validate: 'frontmatter.validate',
          };
          if (subcommand in FRONTMATTER_SDK_MAP) {
            const handled = _dispatchNonFamily({
              registryCommand: FRONTMATTER_SDK_MAP[subcommand],
              registryArgs: args.slice(2),
              legacyCommand: 'frontmatter',
              legacyArgs: args.slice(1),
              cwd,
              raw,
              error,
              output: output,
            });
            if (handled) return;
          }
          // CJS fallback (SDK unavailable or unknown subcommand)
          if (subcommand === 'get') {
            // The field is `--field <k>` or one positional word after the file (shipped callers pass
            // `frontmatter.get <file> <field>`); a second word, or a word beside --field, is a stray.
            const fmGetSpec = specFor('frontmatter.get');
            const fmGetParsed = parseNamedArgsOrExit(args, fmGetSpec, error);
            const fmGetWords = positionalWords(args, fmGetSpec, 3);
            const fmGetAllowed = fmGetParsed.field === null ? 1 : 0;
            if (fmGetWords.length > fmGetAllowed) {
              error(`unexpected positional argument ${formatDiagnosticToken(fmGetWords[fmGetAllowed])}`, ERROR_REASON.USAGE);
            }
            frontmatter.cmdFrontmatterGet(invokingDirCtx(cwd, ctx), file, fmGetParsed.field ?? fmGetWords[0], raw);
          } else if (subcommand === 'set') {
            const { field, value } = parseNamedArgsOrExit(args, specFor('frontmatter.set'), error);
            frontmatter.cmdFrontmatterSet(invokingDirCtx(cwd, ctx), file, field, value !== null ? value : undefined, raw);
          } else if (subcommand === 'merge') {
            frontmatter.cmdFrontmatterMerge(invokingDirCtx(cwd, ctx), file, parseNamedArgsOrExit(args, specFor('frontmatter.merge'), error).data, raw);
          } else if (subcommand === 'validate') {
            frontmatter.cmdFrontmatterValidate(invokingDirCtx(cwd, ctx), file, parseNamedArgsOrExit(args, specFor('frontmatter.validate'), error).schema, raw);
          } else {
            error('Unknown frontmatter subcommand. Available: get, set, merge, validate', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeEval({ args, raw, error, ctx }) {
    routeEvalCommand({ evalMod, args, cwd: ctx.projectRoot, raw, error });
  }

  function routeVerification({ args, cwd, raw, error, ctx }) {
    routeVerificationCommand({
            verification,
            args,
            cwd,
            ctx,
            raw,
            error,
          });
  }

  function routeGenerateSlug({ args, cwd, raw, error }) {
    parseNamedArgsOrExit(args, specFor('generate-slug'), error);
    // Phase 6 (#3575): dispatch via SDK executeForCjs when available.
          // SDK handler: generateSlug in sdk/src/query/utils.ts.
          const handled = _dispatchNonFamily({
            registryCommand: 'generate-slug',
            registryArgs: args.slice(1),
            legacyCommand: 'generate-slug',
            legacyArgs: args.slice(1),
            cwd,
            raw,
            error,
            output: output,
          });
          if (!handled) commands.cmdGenerateSlug(args[1], raw);
  }

  function routeCurrentTimestamp({ args, cwd, raw, error }) {
    // Keep this command on the CJS fast path.
          // Rationale: it is a pure local formatter and avoids SDK bridge startup
          // in tight subprocess loops where Windows CI has shown intermittent
          // native crashes (0xC0000005 / 3221225477).
          parseNamedArgsOrExit(args, specFor('current-timestamp'), error);
          commands.cmdCurrentTimestamp(args[1] || 'full', raw);
  }

  function routeRuntimeIdentity({ args, raw }) {
    parseNamedArgsOrExit(args, specFor('runtime-identity'), error);
    // #3146: report this runtime's package identity so a shipped workflow can
    // tell whether it reached THIS package's gsd-tools or a colliding one.
    // Kept on the CJS fast path for the same reason as current-timestamp — a
    // workflow calls it in a shell block, so SDK bridge startup would be a tax
    // on each of those runs.
    runtimeIdentity.cmdRuntimeIdentity(raw);
  }

  // #5019: one owner for persisting, re-reading and removing the lane evidence.
  function routeLaneEvidencePersist({ args, error }) {
    parseNamedArgsOrExit(args, specFor('lane-evidence-persist'), error);
    laneEvidence.cmdLaneEvidencePersist(args.slice(1), error);
  }

  function routeLaneEvidenceRead({ args, error }) {
    parseNamedArgsOrExit(args, specFor('lane-evidence-read'), error);
    laneEvidence.cmdLaneEvidenceRead(args[1], error);
  }

  function routeLaneEvidenceClear({ args, error, ctx, workstreamContext }) {
    const parsed = parseNamedArgsOrExit(args, specFor('lane-evidence-clear'), error);
    // #7878: with --run and no path, the review of that run.
    const id = workstreamContext?.run?.record.run;
    if (id && (args[1] === undefined || args[1].startsWith('--'))) {
      require('./lib/review-run.cjs').cmdClearRunEvidence(ctx, id, parsed['keep-auto'] === true);
      return;
    }
    laneEvidence.cmdLaneEvidenceClear(args[1], parsed['keep-auto'], error);
  }

  function routeSkillsRoot({ args, raw, error }) {
    parseNamedArgsOrExit(args, specFor('skills-root'), error);
    // #3024: resolve the global skills base directory for a runtime.
    // The sync-skills workflow previously shelled out to install.js --skills-root,
    // but install.js is not shipped in installed trees. gsd-tools IS shipped, so
    // the workflow now calls `gsd-tools query skills-root <runtime>` instead.
    const runtime = args[1];
    if (!runtime) {
      error('Usage: gsd-tools query skills-root <runtime>');
    }
    // Defect B (#3024): validate the runtime id against the shipped capability
    // registry's canonical runtime set BEFORE resolving anything.
    // getGlobalSkillsBase falls through getGlobalConfigDir's unknown-runtime
    // branch to claude's skills root for ANY id it doesn't recognize, so an
    // unknown, empty/whitespace-only, path-traversal, or shell-metacharacter
    // runtime arg would otherwise silently resolve to claude's path instead of
    // failing loudly. isRegisteredRuntimeId does an own-property lookup (not a
    // bare index), rejecting `__proto__`/`constructor`/`prototype` runtime
    // ids, and is the SAME validator install.js's `--skills-root` entry point
    // calls, so the two shipped entry points can never diverge on which
    // runtime ids they accept.
    if (!isRegisteredRuntimeId(runtime)) {
      error(`Unknown runtime "${runtime}" — must be a registered runtime id`);
    }
    const trimmedRuntime = typeof runtime === 'string' ? runtime.trim() : '';
    const skillsRoot = getGlobalSkillsBase(trimmedRuntime);
    if (skillsRoot === null) {
      error(`No skills root found for runtime "${trimmedRuntime}"`);
    }
    output({ skills_root: skillsRoot }, raw, skillsRoot);
  }

  // #7878: the verb of the sync-skills workflow. Its arguments come from the run record.
  function routeSkillsSync({ args, error, ctx, workstreamContext }) {
    parseNamedArgsOrExit(args, specFor('skills-sync'), error);
    const id = workstreamContext?.run?.record.run;
    if (!id) error('skills-sync requires --run <id>', ERROR_REASON.USAGE);
    require('./lib/skills-sync.cjs').cmdSkillsSync(ctx, id);
  }

  function routeProjectInstructionFile({ args, cwd, raw, error }) {
    // #1529: pure runtime→filename projection. Backs the
          // `gsd_run query project-instruction-file --runtime <r>` call in
          // new-project.md so the bash workflow and profile-output.cjs share one
          // source of truth (getProjectInstructionFile in runtime-name-policy.cjs).
          // No SDK bridge — pure local lookup, runs before .planning/ exists.
          const { getProjectInstructionFile } = require('./lib/runtime-name-policy.cjs');
          // --runtime <value> (space or = form); default to empty so the safe
          // AGENTS.md cross-agent default applies. The first bare word also works
          // (lenient), and the flag wins over it.
          const pifSpec = specFor('project-instruction-file');
          const pifParsed = parseNamedArgsOrExit(args, pifSpec, error);
          const pifRuntime = pifParsed.runtime
            || positionalWords(args, pifSpec).find((w) => !w.startsWith('-'))
            || '';
          // A retired runtime id now THROWS rather than resolving (#4709 AC#1).
          // Map it to the same clean single-line error routeSkillsRoot emits for
          // an unknown runtime — a CLI must not answer a bad flag value with a
          // stack trace. The thrown message already names the successor and the
          // retiring issue, so it is surfaced verbatim.
          let filename;
          try {
            filename = getProjectInstructionFile(pifRuntime);
          } catch (err) {
            if (err && err.code === 'GSD_RETIRED_RUNTIME') error(err.message);
            throw err;
          }
          process.stdout.write(filename + '\n');
  }

  function routeListTodos({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('list-todos'), error);
    commands.cmdListTodos(ctx, args[1], raw);
  }

  function routeListSeeds({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('list-seeds'), error);
    commands.cmdListSeeds(ctx, args[1], raw);
  }

  function routeVerifyPathExists({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('verify-path-exists'), error);
    commands.cmdVerifyPathExists(invokingDirCtx(cwd, ctx), args[1], raw);
  }

  // #6533 (ADR-6178 D3): decide whether this quick task schedules an annotated hook, and write its TASK.json when
  // it does. With --run the run holds the task (#7888); else the description is read from stdin, and only when the
  // file is written.
  function routeQuickTasksTaskJson({ args, raw, error, ctx, workstreamContext }) {
    const parsed = parseNamedArgsOrExit(args, specFor('quick-tasks-task-json'), error);
    loopResolver.cmdQuickTasksTaskJson(ctx, {
      quickId: parsed['quick-id'],
      quickModes: parsed['quick-modes'],
      run: quickRunInput(ctx, workstreamContext),
      readDescription: () => fs.readFileSync(0).toString('utf8'),
    }, raw);
  }

  function routeQuickTasksMigrate({ args, cwd, raw, ctx }) {
    parseNamedArgsOrExit(args, specFor('quick-tasks-migrate'), error);
    // #3730 (option b, maintainer decision 2026-09-02): the supported repair
    // path for a legacy Quick Tasks table GSD's own pre-registry prose created.
    // Silent no-op when the section is absent or the table is already canonical
    // — the quick/fast workflows call this before their first append, so the
    // migration runs exactly once, on the first quick run, unprompted otherwise.
    const planningPath = planningDir(ctx);
    const statePath = path.join(planningPath, 'STATE.md');
    if (!fs.existsSync(statePath)) {
      if (planningPath !== planningRoot(ctx)) {
        throw new ExitError(1, `quick-tasks-migrate: STATE.md not found at ${statePath}`);
      }
      output({ ok: true, migrated: false, reason: `STATE.md not found at ${statePath}` }, raw);
      return;
    }
    const { migrateQuickTasksTable } = require('./lib/markdown-table.cjs');
    let report;
    state.readModifyWriteStateMd(statePath, (content) => {
      const result = migrateQuickTasksTable(content);
      if (!result.ok) {
        throw new ExitError(1, `⚠ quick-tasks-migrate: ${result.reason}`);
      }
      report = result.value;
      return result.value.content;
    }, ctx, { resync: false });
    output({
      ok: true,
      migrated: report.migrated,
      ...(report.migrated ? { from: report.from, rows: report.rows } : {}),
    }, raw);
  }

  /** The record of `--run` as a router reads it, and the writer of its step values (#7888). */
  function runInput(ctx, workstreamContext) {
    const loaded = workstreamContext?.run;
    if (!loaded) return undefined;
    const id = workstreamContext.runId;
    return {
      values: loaded.record.values,
      steps: loaded.record.steps,
      file: loaded.file,
      store(key, value) {
        const stored = require('./lib/run-context.cjs').setRunValue(ctx, id, key, value);
        if (!stored.ok) error(stored.message, stored.reason);
      },
      tryStore(key, value) {
        const stored = require('./lib/run-context.cjs').setRunValue(ctx, id, key, value);
        return stored.ok ? null : { ok: false, reason: stored.message, code: stored.reason };
      },
      stored(key) {
        const now = require('./lib/run-context.cjs').readRun(ctx, id);
        return now.ok ? now.value.record.steps[key] : undefined;
      },
    };
  }

  /** The record of `--run` as the two quick hook verbs read it (#7888). */
  function quickRunInput(ctx, workstreamContext) {
    const loaded = workstreamContext?.run;
    if (!loaded) return undefined;
    const modes = require('./lib/run-context.cjs').runValue(ctx, workstreamContext.runId, 'quick_modes');
    return {
      workflow: loaded.record.workflow,
      steps: loaded.record.steps,
      values: loaded.record.values,
      // Only a quick run has a mode set; another run is refused by its workflow.
      modes: modes.ok ? modes.value : undefined,
    };
  }

  /**
   * #7888 `quick-tasks-log --run <id>`: the row of a fast task, its text taken from the run. A legacy table is migrated
   * first. Without STATE.md or a table it can take, nothing is written and the reason is printed.
   */
  function routeQuickTasksLog({ args, cwd, raw, ctx, workstreamContext }) {
    parseNamedArgsOrExit(args, specFor('quick-tasks-log'), error);
    const run = runInput(ctx, workstreamContext);
    const task = run?.steps.task_text || run?.values.task;
    if (!task) error('Usage: quick-tasks-log --run <id> (the run holds the task text)', ERROR_REASON.USAGE);
    const skip = (reason) => output({ logged: false, reason }, raw);

    const statePath = path.join(planningDir(ctx), 'STATE.md');
    if (!fs.existsSync(statePath)) return skip(`STATE.md not found at ${statePath}`);
    const { appendQuickTaskRow, migrateQuickTasksTable } = require('./lib/markdown-table.cjs');
    const { realClock } = require('./lib/clock.cjs');
    const { execGit } = require('./lib/shell-command-projection.cjs');
    const hash = execGit(['rev-parse', '--short', 'HEAD'], { cwd });
    const row = { description: task, date: realClock.localToday(), commit: hash.exitCode === 0 && hash.stdout ? hash.stdout : '—' };
    const add = (content) => {
      const migrated = migrateQuickTasksTable(content);
      return migrated.ok ? appendQuickTaskRow(migrated.value.content, row) : migrated;
    };
    const planned = add(fs.readFileSync(statePath, 'utf8'));
    if (!planned.ok) return skip(planned.reason);
    let written;
    state.readModifyWriteStateMd(statePath, (content) => {
      written = add(content);
      return written.ok ? written.value.content : content;
    }, ctx, { resync: false });
    if (!written.ok) return skip(written.reason);
    output({ logged: true, row: written.value.row }, raw);
  }

  function routeQuickTasksAppend({ args, cwd, raw, error, ctx }) {
    // #2133 / ADR-2143 §3,§7: schema-backed replacement for fast.md's inline
          // `awk NF-2` Quick Tasks column arithmetic. Row construction is delegated
          // to the pure appendQuickTaskRow (markdown-table.cjs); this case only
          // handles the I/O (read STATE.md, resolve date/commit, write STATE.md).
          // Ambiguous boundary (ADR-3473 §8.4 Item 2 note): this command accepts
          // EITHER a positional free-text description (args[1]) OR --task
          // <value> — the same token index is a caller-owned positional in one
          // input shape and a flag in the other, which a single fixed
          // `positionals` cursor cannot represent. The spec declares the
          // description a free word (`freePositionals`), so the `|| args[1]`
          // fallback (positional form) and the --task form both keep working,
          // while an undeclared flag is refused.
          // #3356 defect 1: `--quick-id` / `--slug` / `--directory` are
          // OPTIONAL widenings. A caller with no quick id or task directory
          // (fast.md, the original #2133 caller) omits them and keeps the
          // exact prior ordinal-`#`/`'—'`-Directory row. A caller that DOES
          // have a real quick id + task dir (i.e. can match `workflows/
          // quick.md`'s own Step 7c row for the same inputs) supplies them
          // and gets the byte-equivalent canonical row `quick.md:632`
          // documents — closing the false-equivalence gap `quick.md:627`
          // claims. `--directory` wins outright when given explicitly;
          // otherwise a supplied `--quick-id` + `--slug` pair derives the
          // canonical permalink the same way `workflows/quick.md` renders it.
          // #4906 Phase 3 (#4958, evidence #4736): `--status` is the OPTIONAL
          // widening that closes the last gap between this CLI and
          // `workflows/quick.md`'s own Step 7c row shapes. `appendQuickTaskRow`
          // (markdown-table.cjs) has always accepted `status` — the schema's
          // `Status` column exists precisely for `$VALIDATE_MODE` runs — but
          // nothing on this CLI surface could set it, so quick.md's
          // VALIDATE_MODE branch had no escaping-safe path and kept
          // interpolating `${DESCRIPTION}` into raw markdown (#4736 D1: an
          // unescaped `|` in a task description permanently rags the table).
          // Omitted, `status` stays undefined and `appendQuickTaskRow` falls
          // back to its own `'—'` default — unchanged for every existing
          // caller (fast.md, quick.md's non-VALIDATE_MODE branch).
          const qtaSpec = specFor('quick-tasks-append');
          const qtaParsed = parseNamedArgsOrExit(args, qtaSpec, error);
          // The positional description is the first free word, never a flag (`--status ok desc` reads `desc`).
          const qtaTask = qtaParsed.task || positionalWords(args, qtaSpec)[0];
          if (!qtaTask) {
            error('quick-tasks-append requires --task <description> (or a positional description)', ERROR_REASON.USAGE);
          }
          const qtaQuickId = qtaParsed['quick-id'] || undefined;
          const qtaSlug = qtaParsed['slug'] || undefined;
          const qtaDirectory = qtaParsed['directory']
            || (qtaQuickId && qtaSlug ? `[${qtaQuickId}-${qtaSlug}](./quick/${qtaQuickId}-${qtaSlug}/)` : undefined);
          const qtaStatus = qtaParsed['status'] || undefined;
          // #7888: a caller that means one branch writes nothing from another.
          const qtaBranch = qtaParsed['require-branch'] || undefined;
          if (qtaBranch) {
            const { execGit } = require('./lib/shell-command-projection.cjs');
            const current = execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd });
            if (current.exitCode !== 0 || current.stdout !== qtaBranch) {
              error(`quick-tasks-append: the checkout is not on ${printableArg(qtaBranch)}; nothing was written`, ERROR_REASON.WRONG_BRANCH);
            }
          }

          const statePath = path.join(planningDir(ctx), 'STATE.md');
          if (!fs.existsSync(statePath)) {
            error(`quick-tasks-append: STATE.md not found at ${statePath}`, ERROR_REASON.USAGE);
          }

          // #4905: an operator-facing date, so the local calendar day (#2136)
          // through the clock seam, which honors the GSD_NOW_MS pin (#474).
          const { realClock } = require('./lib/clock.cjs');
          const date = realClock.localToday();
          const { execGit } = require('./lib/shell-command-projection.cjs');
          const hashResult = execGit(['rev-parse', '--short', 'HEAD'], { cwd });
          const commit = hashResult.exitCode === 0 && hashResult.stdout ? hashResult.stdout : '—';

          const { appendQuickTaskRow } = require('./lib/markdown-table.cjs');
          // #6530: a quick id that already has its row gets no second one (a resumed task),
          // checked inside the STATE.md lock below, so it holds however the caller carried state.
          const { quickTaskRowExists } = require('./lib/quick-resume.cjs');
          let qtaSkipped = false;

          // #2242 review fix: route the read -> mutate -> write cycle through
          // state.readModifyWriteStateMd (lib/state.cjs) instead of a raw
          // fs.readFileSync + fs.writeFileSync pair, so the whole read-modify-write
          // is atomic under STATE.md's lockfile — closing the lost-update race a
          // raw read/write pair left open (cf. #500/#905/#1230). This mirrors the
          // pattern every other STATE.md-mutating case in state.cts uses (e.g.
          // cmdStateAddBlocker, cmdStateAddDecision): a mutable outer variable
          // captures the pure helper's side output, and a fail-loud reason throws
          // ExitError from INSIDE the transform (readModifyWriteStateMd's finally
          // still releases the lock before the throw propagates; the transform
          // throws before returning new content, so nothing is ever written).
          let mutation;
          // #3356 defect 2: this write touches only the Quick Tasks body
          // table — a single appended row — so it must not trigger the
          // default full re-derive of the disk-derived `progress.*`
          // frontmatter block. `{ resync: false }` mirrors every other
          // body-only STATE.md writer's convention (src/state.cts's own
          // docstring on `readModifyWriteStateMd` prescribes it); this route
          // was the lone outlier still passing no options at all.
          state.readModifyWriteStateMd(statePath, (content) => {
            if (qtaQuickId && quickTaskRowExists(content, qtaQuickId, qtaSlug)) {
              qtaSkipped = true;
              return content;
            }
            const result = appendQuickTaskRow(content, {
              description: qtaTask,
              date,
              commit,
              status: qtaStatus,
              quickId: qtaQuickId,
              directory: qtaDirectory,
            });
            if (!result.ok) {
              // Mirrors fast.md's old "skip with a brief log" behaviour (#2133): this
              // is an expected, recoverable condition (no table / unrecognized
              // schema), not a hard crash. ExitError sets a non-zero exit code (so
              // fast.md's `|| echo ...` fallback fires) without calling
              // process.exit() directly — stdout stays flushed and untouched.
              throw new ExitError(1, `⚠ quick-tasks-append: ${result.reason}`);
            }
            mutation = result.value;
            return result.value.content;
          }, ctx, { resync: false });

          // #5830: an over-long description is written verbatim, exit stays 0;
          // the warning rides in the JSON `warnings` (prose string[], the
          // repo-wide meaning of that field) and, in --raw mode where stdout
          // carries only the row, goes to stderr.
          if (qtaSkipped) {
            output({ ok: true, skipped: true, reason: 'row_exists', row: null, commit, warnings: [] }, raw, '');
            return;
          }
          if (raw) {
            for (const w of mutation.warnings) process.stderr.write(`⚠ quick-tasks-append: ${w}\n`);
          }
          output({ ok: true, row: mutation.row, commit, variant: mutation.variant, warnings: mutation.warnings }, raw, mutation.row);
  }

  /**
   * #6699 — `review id-seed|check-ids|open-findings|archive-pass`: the review pass history a re-review and `--fix` read.
   * Each takes `--phase <N>` (or `--phase-dir <dir>`); only `archive-pass` writes, and only a new `.pass-<k>.md` copy.
   */
  function routeReview({ args, raw, error, ctx, workstreamContext }) {
    const sub = args[1];
    // #7878: the verbs of a code-review run. Each takes the global `--run` and nothing of the phase.
    const ofRun = {
      scope: 'cmdReviewScope',
      start: 'cmdReviewStart',
      'structural-findings': 'cmdReviewStructuralFindings',
      accept: 'cmdReviewAccept',
      'fix-start': 'cmdReviewFixStart',
      'fix-loop': 'cmdReviewFixLoop',
      'fix-finish': 'cmdReviewFixFinish',
    };
    if (sub !== 'id-seed' && sub !== 'check-ids' && sub !== 'open-findings' && sub !== 'archive-pass' && !Object.hasOwn(ofRun, sub)) {
      error(`Usage: review <id-seed|check-ids|open-findings|archive-pass> --phase <N> | review <${Object.keys(ofRun).join('|')}> --run <id>`, sub === undefined ? ERROR_REASON.USAGE : ERROR_REASON.SDK_UNKNOWN_COMMAND);
      return;
    }
    const options = parseNamedArgsOrExit(args, specFor(`review.${sub}`), error);
    if (Object.hasOwn(ofRun, sub)) {
      const id = workstreamContext?.run?.record.run;
      if (!id) error(`review ${sub} requires --run <id>`, ERROR_REASON.USAGE);
      const run = require('./lib/review-run.cjs');
      if (sub === 'structural-findings') run.cmdReviewStructuralFindings(ctx, id);
      else if (sub === 'fix-loop') run.cmdReviewFixLoop(ctx, id, options.after ?? null, raw);
      else if (sub === 'fix-finish') run.cmdReviewFixFinish(ctx, id, options['agent-failed'] === true, raw);
      else run[ofRun[sub]](ctx, id, raw);
      return;
    }
    const lib = require('./lib/review-history.cjs');
    if (sub === 'id-seed') lib.cmdReviewIdSeed(ctx, options, raw);
    else if (sub === 'check-ids') lib.cmdReviewCheckIds(ctx, options, raw);
    else if (sub === 'open-findings') lib.cmdReviewOpenFindings(ctx, options, raw);
    else lib.cmdReviewArchivePass(ctx, options, raw);
  }

  /**
   * #4863 — `review-scope select|carry|append`: the plan subset a `/gsd-review` run covers, the
   * prior-review block a scoped run carries, and the append of that block to REVIEWS.md. Touches only the paths it is given.
   */
  // File-path flags (--phase-dir, --reviews-file, --block-file) keep the invoking directory as the base a relative path resolves
  // against (#2844); `cwd` here is the project root, used for containment and the repo-relative `rel`.
  function routeReviewScope({ args, cwd, raw, error, invokingCwd }) {
    const base = invokingCwd || cwd;
    const sub = args[1];
    if (sub !== 'select' && sub !== 'carry' && sub !== 'append') {
      error('Usage: review-scope <select --phase-dir <dir> -- <review argv> | carry --phase-dir <dir> --reviews-file <path> | append --phase-dir <dir> --reviews-file <path> --block-file <path>>', sub === undefined ? ERROR_REASON.USAGE : ERROR_REASON.SDK_UNKNOWN_COMMAND);
      return;
    }
    const parsed = parseNamedArgsOrExit(args, specFor(`review-scope.${sub}`), error);
    const lib = require('./lib/review-scope.cjs');
    if (sub === 'select') {
      const phaseDir = path.resolve(base, parsed['phase-dir']);
      const tokens = parsed['--'] || [];
      const request = lib.parseReviewScopeArgs(tokens);
      if (!request.ok) {
        error('review-scope: ' + request.detail, ERROR_REASON.USAGE);
        return;
      }
      const collected = lib.collectReviewPlanCandidates(phaseDir);
      if (!collected.ok && collected.reason === 'name_clash') {
        error('review-scope: ' + collected.detail, ERROR_REASON.REVIEW_SCOPE_PLAN_NAME_CLASH, { plan: collected.plan, matches: collected.matches });
        return;
      }
      if (!collected.ok) {
        if (collected.file === undefined) {
          error('review-scope: cannot read the phase directory ' + formatDiagnosticToken(phaseDir) + ': ' + collected.detail, ERROR_REASON.REVIEW_SCOPE_UNREADABLE);
        } else {
          error('review-scope: cannot review plan ' + formatDiagnosticToken(collected.file) + ': ' + collected.detail, ERROR_REASON.REVIEW_SCOPE_UNREADABLE, { plan: collected.file });
        }
        return;
      }
      const { candidates } = collected;
      const sel = lib.selectReviewPlans(candidates, request.request);
      if (!sel.ok) {
        if (sel.reason === 'plan_not_found') {
          const { missing, available } = sel;
          error('review-scope: no plan in this phase has the id ' + missing.map(formatDiagnosticToken).join(', ') + '. Plan ids: ' + (available.join(', ') || '(none)'), ERROR_REASON.REVIEW_SCOPE_PLAN_NOT_FOUND, { missing, available });
        } else if (sel.reason === 'name_clash') {
          error('review-scope: ' + sel.detail, ERROR_REASON.REVIEW_SCOPE_PLAN_NAME_CLASH, { plan: sel.plan, matches: sel.matches });
        } else if (sel.reason === 'usage') {
          error('review-scope: ' + sel.detail, ERROR_REASON.USAGE);
        } else if (sel.reason === 'plan_ambiguous') {
          const { token, matches } = sel;
          error('review-scope: the plan id ' + formatDiagnosticToken(token) + ' matches more than one plan: ' + matches.map(formatDiagnosticToken).join(', ') + '. Name the full id.', ERROR_REASON.REVIEW_SCOPE_PLAN_AMBIGUOUS, { token, matches });
        } else {
          const { scope, detail } = sel;
          error('review-scope: ' + detail, ERROR_REASON.REVIEW_SCOPE_EMPTY, { scope });
        }
        return;
      }
      const payload = {
        scope: sel.scope,
        total: candidates.length,
        plans: sel.plans.map((c) => ({ id: c.id, file: c.file, path: path.join(phaseDir, c.file).replace(/\\/g, '/'), rel: lib.repoRelativePath(cwd, path.join(phaseDir, c.file), phaseDir, c.file), gap_closure: c.gapClosure, executed: c.executed })),
        excluded: sel.excluded,
      };
      output(payload, raw, JSON.stringify(payload));
      return;
    }
    const allowed = lib.checkReviewsFilePath(path.resolve(base, parsed['reviews-file']), path.resolve(base, parsed['phase-dir']), cwd);
    if (!allowed.ok) {
      error('review-scope ' + sub + ': ' + allowed.detail, ERROR_REASON.USAGE);
      return;
    }
    const reviewsPath = allowed.path;
    if (sub === 'append') {
      const done = lib.appendPriorReviewBlockToFile(reviewsPath, path.resolve(base, parsed['block-file']));
      if (!done.ok) {
        error('review-scope append: ' + done.detail, done.reason === 'refused' ? ERROR_REASON.REVIEW_SCOPE_APPEND_REFUSED : done.reason === 'write_failed' ? ERROR_REASON.REVIEW_SCOPE_WRITE_FAILED : ERROR_REASON.REVIEW_SCOPE_UNREADABLE);
        return;
      }
      const payload = done.appended ? { appended: true, entries: done.entries } : { appended: false };
      output(payload, raw, JSON.stringify(payload));
      return;
    }
    const read = lib.readReviewsFile(reviewsPath);
    if (!read.ok) {
      error('review-scope carry: ' + read.detail, ERROR_REASON.REVIEW_SCOPE_UNREADABLE);
      return;
    }
    const block = lib.buildPriorReviewBlock(read.text, { projectDir: cwd });
    output({ carried: block !== '', block }, raw, block);
  }

  /**
   * ADR-2782 Phase 5b (#2799) — the seam that lets `invoke_reviewers` iterate declared lanes.
   *
   * Replaces ~640 lines of hand-authored per-CLI bash with three subcommands:
   *   plan    --selected a,b   → resolved lanes (slug, section, availability) as JSON
   *   invoke  --slug X         → probe + run one lane, writing its review/stub into the run dir
   *   sections --selected a,b  → ordered `slug<TAB>reviewsSection`, for write_reviews
   *
   * Lanes run SEQUENTIALLY (the workflow loops and calls `invoke` once per lane) because the
   * original legs did — parallel invocation trips provider rate limits.
   */
  async function routeReviewLane({ args, cwd, raw, error, ctx, workstreamContext }) {
    const cp = require('node:child_process');
    const fsx = require('node:fs');
    const os = require('node:os');
    const { REVIEWER_LANES, mergeReviewerLanes } = require('./lib/review-lane-descriptor.cjs');
    const { resolveLanePlan: resolveLanePlanBase, resolveLaneEffort, resolveLaneCap, refuseIfOverCap, renderPromptRefusalStub, artifactPaths, applyPromptOverride } = require('./lib/review-lane-invocation.cjs');
    const { estimateTokens } = require('./lib/prompt-budget.cjs');
    // OpenCode 2.x argv differs from 1.x (no --variant; effort rides on the model as `#variant`;
    // ADR-5331 D5/D8). The generation is probed lazily, only when the opencode lane is resolved.
    const resolveLanePlan = (laneInput) => {
      if (!laneInput || !laneInput.lane || laneInput.lane.slug !== 'opencode') return resolveLanePlanBase(laneInput);
      const ocv = require('./lib/opencode-version.cjs');
      const adapted = ocv.adaptLaneInputForGeneration(laneInput, ocv.detectOpencodeGeneration().generation);
      for (const w of adapted.warnings) process.stderr.write('gsd: ' + w + '\n');
      return ocv.adaptLanePlanForGeneration(resolveLanePlanBase(adapted.input), ocv.detectOpencodeGeneration().generation);
    };
    const modelCatalog = require('./lib/model-catalog.cjs');
    const runner = require('./lib/review-lane-runner.cjs');
    const cfgLoader = require('./lib/config-loader.cjs');
    const capabilityLoader = require('./lib/capability-loader.cjs');

    const sub = args[1];
    // Fail fast on an unrecognized subcommand. Without this check, `sub` fell through
    // to the `sub !== 'invoke'` usage-error branch far below (after loading the
    // capability registry AND building a per-lane plan for every lane) before ever
    // reporting the error. That made an invalid subcommand slow instead of instant, and
    // under bench load `review-lane bogus` could exceed a caller's spawn timeout and be
    // killed before writing anything to stderr — the CI-observed failure was empty stdout
    // AND stderr, not the expected usage message (#3148). The plan path used to be far
    // heavier still: it spawned one child `query resolve-execution` process PER LANE to
    // fetch effort, up to 12 subprocess spawns for the default set. #4255 resolves effort
    // in-process from the lane's own declaration, so that cost is gone; the fail-fast
    // check stays because building 12 plans is still work an unrecognized sub should skip.
    // `plan`/`invoke` are the only subs that need the expensive plan-building path
    // below; `sections`/`flags` return earlier still. Anything else errors here, before
    // any of that work starts.
    const REVIEW_LANE_USAGE = 'Usage: review-lane <plan|invoke|sections|flags|availability|dispatch-step|explicit-from-argv> [--selected a,b] [--run-dir D] [--repo-root R]';
    if (!['plan', 'invoke', 'sections', 'flags', 'availability', 'dispatch-step', 'explicit-from-argv'].includes(sub)) {
      error(REVIEW_LANE_USAGE, sub === undefined ? ERROR_REASON.USAGE : ERROR_REASON.SDK_UNKNOWN_COMMAND);
      return;
    }
    // Each sub declares its own flags (`--explicit` is a value under dispatch-step and a boolean
    // under invoke), and the parse comes before any config, registry or lane work.
    const parsedFlags = parseNamedArgsOrExit(args, specFor(`review-lane.${sub}`), error);
    // #7878: `dispatch-step --run` takes its inputs from the run record; the documented flag form is unchanged.
    let ofRun = null;
    const runId = sub === 'dispatch-step' ? workstreamContext?.run?.record.run : undefined;
    if (runId) {
      ofRun = require('./lib/review-run.cjs').laneInputs(ctx, runId);
      if (ofRun === null) return;
    }
    const runDir = ofRun ? ofRun.runDir : parsedFlags['run-dir'] || '.';
    const repoRoot = ofRun ? ofRun.repoRoot : parsedFlags['repo-root'] || cwd;

    // Resolved config, read ONCE. Reading in-process (rather than shelling out to config-get per
    // key, as the legs did) is what removes the stringly `"null"` sentinel the bash had to test for.
    // `loadConfigResolved` returns a PROVENANCE WRAPPER (`{config, source, degraded, reason}`),
    // not the config — using the wrapper directly silently resolves every key to undefined, which
    // reads exactly like "nothing configured" and drops every model override without an error.
    let resolved = {};
    try { resolved = (cfgLoader.loadConfigResolved(ctx) || {}).config || {}; } catch { resolved = {}; }
    const configGet = (key) => {
      let cur = resolved;
      for (const part of String(key).split('.')) {
        if (cur === null || typeof cur !== 'object') return undefined;
        cur = Object.prototype.hasOwnProperty.call(cur, part) ? cur[part] : undefined;
      }
      return cur;
    };

    // #7971: the host in the consent record of the lane's capability, for both run paths. The record
    // has the capability id from the registry; a first-party lane has none and is not consent-gated.
    const consentedHostOf = (lane) => {
      if (!lane.capabilityId) return undefined;
      try {
        const consent = require('./lib/capability-consent.cjs');
        const projectRoot = require('./lib/project-root.cjs').consentProjectRoot(cwd);
        return consent.readConsentedReviewerHost({ projectRoot, id: lane.capabilityId });
      } catch { return undefined; }
    };

    // Shared by `invoke` and `dispatch-step` (#4209) — both need the SAME bounded
    // spawn/http/fs seam `runLane` requires (RunnerDeps). Factored out so the two
    // callers can never disagree about how a lane's binary is resolved or how its
    // process is bounded; a fix to either reaches both.
    const buildLaneRunnerDeps = () => ({
      spawn: (binary, argv, opts) => {
        // #3086: on Windows, reviewer CLIs (gemini, codex, etc.) are installed
        // as .cmd shims. spawnSync with a bare name + shell:false fails with
        // ENOENT (CreateProcess cannot start .cmd). Apply the same #2667 shim
        // gate used in runWithTimeout: detect .cmd/.bat and mediate through
        // cmd.exe /d /s /c with an explicit argv array (no shell:true).
        //
        // #3275: descriptors declare BARE names, so the gate above never saw an
        // extension — resolve through the shared PATH+PATHEXT resolver FIRST
        // (the same one `hasBinary` uses, so probe and spawn can never disagree
        // about what the lane's binary is). POSIX keeps the bare name: Node's own
        // PATH search already worked there, and the #3275 acceptance contract
        // holds macOS/Linux behavior unchanged. A name that resolves to nothing
        // falls back to the declared name so the ENOENT still surfaces (#3086).
        // #3411: the resolve-then-mediate pair is one seam call now. Both halves had
        // private copies here; `projectSpawnInvocation` owns them, so a fix to either
        // reaches every spawn site instead of only this one.
        //
        // Unlike execTool, this lane adopts the RESOLVED path even for a non-batch
        // binary: that is the behavior #3445 shipped and `deps.hasBinary` answers
        // from the same resolver, so probe and spawn must agree on the exact file.
        const { projectSpawnInvocation } = require('./lib/shell-command-projection.cjs');
        const { command: spawnBinary, args: spawnArgv, windowsVerbatimArguments } = projectSpawnInvocation(binary, argv);
        // #7912: the child's stdin is the file itself, or the null device. `input` sends the text
        // through a socket whose only end is a half-close, which a reader on macOS can miss
        // (nodejs/node#67280); then both processes wait. Opened right before the spawn, so
        // nothing in between can leak it.
        const stdinFd = opts.stdinPath ? fs.openSync(opts.stdinPath, 'r') : undefined;
        let r;
        try {
          // POSIX opens a folder without an error, and the child would then report a failed read of its own.
          if (stdinFd !== undefined && fs.fstatSync(stdinFd).isDirectory()) {
            throw Object.assign(new Error(`EISDIR: the prompt is a folder, not a file: ${opts.stdinPath}`), { code: 'EISDIR' });
          }
          r = cp.spawnSync(spawnBinary, spawnArgv, {
            stdio: [stdinFd ?? 'ignore', 'pipe', 'pipe'],
            encoding: 'utf8',
            timeout: opts.timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 64 * 1024 * 1024,
            shell: false, // argv array only — never a shell string (no interpolation of config values)
            // #2483: a lane's declared env pairs merged OVER this process's environment, for this
            // child only. Passing a fresh object leaves `process.env` untouched, so nothing leaks
            // into the orchestrating session or into the next lane.
            ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
            ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          });
        } finally {
          if (stdinFd !== undefined) fs.closeSync(stdinFd);
        }
        return {
          status: r.status,
          stdout: r.stdout || '',
          stderr: r.stderr || '',
          errorCode: r.error && r.error.code ? r.error.code : undefined,
        };
      },
      httpJson: async (url, opts) => {
        try {
          const res = await fetch(url, {
            method: opts.method,
            headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
            body: opts.body,
            // Never follow a redirect: the egress check compares the CONFIGURED host, so a
            // followed redirect would send the review prompt to a host the user never named (#5433).
            redirect: 'manual',
            signal: AbortSignal.timeout(opts.timeoutMs),
          });
          // probe:true marks a reachability probe: the status line is the answer (body '', so a stalled
          // body cannot turn a replying server into `missing`), except readBody:true on a 2xx.
          if (opts.probe) {
            // #5963: a default-host probe may judge a 2xx body's shape (size-capped); see probeBody.
            const body = await require('./lib/http-body-cap.cjs').probeBody(res, opts.readBody === true);
            return { ok: res.ok, status: res.status, body };
          }
          if (res.status >= 300 && res.status < 400) {
            res.body?.cancel().catch(() => {});
            const location = res.headers.get('location');
            let target = 'without a Location header';
            if (location) {
              target = 'to an unparseable Location';
              try { target = `to ${new URL(location, url).host}`; } catch { /* keep the unparseable wording */ }
            }
            // Host and path only: a configured URL may carry credentials that must not reach a review file.
            const asked = (() => { try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return 'the configured URL'; } })();
            return {
              ok: false,
              status: res.status,
              body: '',
              error: `${asked} answered HTTP ${res.status}, redirecting ${target}. The lane does not follow redirects; configure the final URL as the lane's host.`,
            };
          }
          return { ok: res.ok, status: res.status, body: await res.text() };
        } catch (e) {
          return { ok: false, status: 0, body: '', error: e && e.message ? e.message : String(e) };
        }
      },
      readFile: (p) => fsx.readFileSync(p, 'utf8'),
      writeFile: (p, c) => require('./lib/shell-command-projection.cjs').platformWriteInPlaceSync(p, c, 'utf8'),
      exists: (p) => fsx.existsSync(p),
      // #5491: a plan the read check reads, through one descriptor and within its bound.
      readPlanBounded: (p, maxBytes) => require('./lib/review-read-check.cjs').readPlanBounded(p, maxBytes),
      // #4811: the files a bare-filename review citation is looked up among.
      repoFiles: (root) => runner.listRepoFiles(root),
      // PATH scan rather than spawning `command -v` / `where`. Two reasons: it spawns nothing at
      // all (a probe that costs a process is a probe you avoid running, which is how the original
      // Kimi probe ended up unbounded), and `shell: true` with an args array is deprecated in
      // Node 26 (DEP0190) because the arguments are concatenated rather than escaped.
      //
      // #3275: the scan lives in `resolveSpawnBinary` now, SHARED with `deps.spawn`
      // above. Two private copies of "what is this declared binary?" is how the
      // defect hid: the probe resolved WITH PATHEXT while spawn resolved WITHOUT,
      // so a lane reported available for a spawn that could never start. One
      // resolver, both seams — if one changes, the other changes with it.
      hasBinary: (name) => resolveSpawnBinary(name) !== null,
      configGet,
      homeDir: os.homedir(),
      warn: (m) => process.stderr.write(`${m}\n`),
    });

    const selected = (parsedFlags.selected || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    // #5266: `<slug>:available|missing` per openai-http lane. Host + default come from the lane
    // descriptor (resolveLanePlan), probing is runner.probeLane — review.md keeps no host table.
    // Prerequisite binaries (jq) are reported separately by the workflow, not folded in here.
    // First-party lanes only: ADR-2782 D5 requires egress/consent before a third-party lane's host is
    // contacted; detection has no such check, so installed third-party lanes are never probed here.
    if (sub === 'availability') {
      const { rows, warnings } = await runner.probeHttpLanes(
        REVIEWER_LANES,
        selected,
        (lane) => resolveLanePlan({ lane, configGet, runDir, repoRoot }),
        buildLaneRunnerDeps(),
      );
      for (const w of warnings) process.stderr.write(`review-lane availability: ${w}\n`);
      process.stdout.write(rows.join('\n') + (rows.length ? '\n' : ''));
      return;
    }

    // ADR-2782 D8 (#2927): the lane map is first-party ∪ INSTALLED overlay
    // `reviewer` bodies, first-party winning on slug collision. Before this merge
    // the map was built from the frozen REVIEWER_LANES array alone, so an installed,
    // consented third-party reviewer lane was roster-visible (deriveReviewerSlugs)
    // and disclosed at install (collectReviewerLaneSurfaces) but never selectable,
    // plannable, or invocable — `sections`/`flags`/`plan`/`invoke` all consumed this
    // one map. The overlay body is field-identical to a ReviewerLane (ADR-2782 D1,
    // "no translation layer"), so `mergeReviewerLanes` is a pure merge, not a
    // projection. loadRegistry is TOTAL and never throws on a malformed overlay
    // (it skips the cap with a warning), and mergeReviewerLanes is total in turn,
    // so a bad third-party manifest cannot take the first-party lanes down with it.
    // `includeInstalled` is what merges project + global overlay caps into the
    // registry; without it the base is first-party-only and this is a no-op.
    let mergedLanes = REVIEWER_LANES;
    try {
      const registry = capabilityLoader.loadRegistry({ includeInstalled: true, cwd });
      mergedLanes = mergeReviewerLanes(REVIEWER_LANES, registry);
    } catch {
      // A registry load failure must never block first-party review. Degrade to the
      // static set — identical to pre-fix behavior — rather than crashing review-lane.
      mergedLanes = REVIEWER_LANES;
    }
    const laneBySlug = new Map(mergedLanes.map((l) => [l.slug, l]));
    const chosen = selected.length ? selected : mergedLanes.map((l) => l.slug);

    // #4209 RQ-02: match a workflow's raw CLI argv (e.g. `--codex`, `--agy`) against the SAME
    // merged first-party+installed-overlay roster this whole function already built above,
    // instead of a workflow re-deriving its own copy of `loadRegistry`/`mergeReviewerLanes` via
    // an inline `node -e` (a rename-only duplicate of the block starting at `mergedLanes =
    // REVIEWER_LANES` above).
    // Everything after `--` is a candidate flag; matched lane slugs print sorted and comma-joined.
    if (sub === 'explicit-from-argv') {
      const candidateArgs = new Set(parsedFlags['--']);
      const slugs = [];
      for (const lane of mergedLanes) {
        const flags = Array.isArray(lane.flags) ? lane.flags : [];
        if (flags.some((f) => candidateArgs.has(f))) slugs.push(lane.slug);
      }
      process.stdout.write([...new Set(slugs)].sort().join(','));
      return;
    }

    if (sub === 'sections') {
      const rows = chosen
        .map((s) => laneBySlug.get(s))
        .filter(Boolean)
        .map((l) => `${l.slug}\t${l.reviewsSection}`);
      process.stdout.write(rows.join('\n') + (rows.length ? '\n' : ''));
      return;
    }

    // Phase 6 (#2800, closes #2272). The reviewer-flag lists in
    // plan-review-convergence.md, autonomous.md and next.md were hand-enumerated in three places
    // and had drifted apart: `--coderabbit` was missing from all three and had been silently
    // falling back to `--codex`. One declared source, three consumers.
    //
    // Emits FLAGS, not slugs: `antigravity` declares two (`--antigravity`, `--agy`), so the flag
    // count (13) is deliberately not the lane count (12). Same output contract as `sections` —
    // one token per line, descriptor order, and no trailing newline on an empty result.
    if (sub === 'flags') {
      const rows = chosen
        .map((s) => laneBySlug.get(s))
        .filter(Boolean)
        .flatMap((l) => (Array.isArray(l.flags) ? l.flags : []))
        // Shape-filtered, not merely non-empty. All three consumers read this through an
        // UNQUOTED `$(gsd_run review-lane flags)` so the newline-separated output word-splits
        // into loop items — which is the intent. Phase 2 (#2795) admits third-party overlay
        // lanes into this same descriptor, so an overlay declaring `--foo bar` would inject a
        // second loop item, and one declaring a glob character would expand against the cwd.
        // Emitting only well-formed flags keeps that from reaching the shell at all.
        .filter((f) => typeof f === 'string' && /^--[a-z0-9][a-z0-9-]*$/.test(f));
      process.stdout.write(rows.join('\n') + (rows.length ? '\n' : ''));
      return;
    }

    // Effort argv is resolved from the LANE's own review configuration (#4255), then rendered
    // through the host's negotiated `effortSurface` so ADR-1239/#2481's trust-boundary invariant
    // still decides whether an argument is emitted at all and the catalog still owns the syntax.
    //
    // What this replaced: a `query resolve-execution gsd-plan-checker --host <slug>` spawn per
    // lane. The agent id was a hardcoded literal, so the `--host` argument chose only the argv
    // RENDERING while the LEVEL always came from the installed plan-checker's frontmatter — `low`
    // under every shipped model profile. Every prompt-fed reviewer therefore ran at a fast
    // structural verifier's effort, and because the rendered argument is a CLI config override it
    // silently beat the effort the operator had configured for that CLI. At `low` a large
    // source-grounded prompt makes a model end its turn with no final message, so the lane came
    // back empty and the stub read as a crash.
    //
    // `resolveLaneEffort` is pure and lives beside the other lane resolution; this closure only
    // injects the rendering, which needs the registry and the catalog.
    const renderLaneEffort = (host, level) => {
      try {
        const surface = commands.effortSurfaceForHost(ctx, host);
        const r = modelCatalog.renderEffortArgv(host, level, surface);
        return { argv: Array.isArray(r && r.argv) ? r.argv : [], value: (r && r.value) || null };
      } catch { return { argv: [], value: null }; }
    };
    const effortFor = (lane) => resolveLaneEffort(lane, configGet, renderLaneEffort);

    // Per-lane prompt cap: `resolveLaneCap` (review-lane-invocation.cjs) owns the #2797 + #4559
    // resolution semantics (shared with src/reviewer-step-dispatch.cts, #4209 R3 — was two
    // verbatim copies). `plan` reports it; `invoke` REFUSES a lane whose prompt is over it
    // (#4559) rather than trimming — the prompt is never edited on the way to a lane.
    const capFor = (lane) => resolveLaneCap(lane, configGet);

    // #4209 (ADR-2782 seam) — the ONE interpreter route for a step that declared
    // `supportsReviewerLanes: true`. Wires `dispatchReviewerLanes` (src/reviewer-step-dispatch.cts)
    // to the SAME plan/invoke machinery `plan`/`invoke` above use, so a step opting in gets exact
    // parity with hand-driven `review-lane plan|invoke` rather than a second implementation.
    // Canonical file paths never travel on argv: a 50+-file scope with long paths approaches the
    // Windows execFileSync argv ceiling. With `--run` they come from the run record and stdin is
    // not read; without it they travel on stdin.
    //
    // Returns EARLY, like `sections`/`flags` above, rather than falling into the `plans` builder
    // below: that builder spawns one `effortFor` child process PER LANE IN THE ROSTER (chosen
    // defaults to every merged lane when nothing is selected), which would burn ~12 wasted spawns
    // on every dispatch-step call whether or not anything was actually selected. `dispatchReviewerLanes`
    // builds its own per-SELECTED-lane plan below instead, bounded by the (typically 0-3) explicitly
    // requested slugs, not the whole roster.
    if (sub === 'dispatch-step') {
      const { dispatchReviewerLanes } = require('./lib/reviewer-step-dispatch.cjs');
      const explicitFlags = ((ofRun ? ofRun.explicit : parsedFlags.explicit) || '').split(',').map((s) => s.trim()).filter(Boolean);
      const depth = (ofRun ? ofRun.depth : parsedFlags.depth) || '';
      const baseSha = (ofRun ? ofRun.baseSha : parsedFlags['base-sha']) || '';
      // #4209: this command IS the reusable capability/step-dispatch trait check — see
      // gsd-core/references/loop-hook-dispatch.md for what supportsReviewerLanes means and why
      // this is the one place it's resolved. Calls the SAME resolver `loop render-hooks` uses,
      // `resolveActiveHooksForPoint`, directly in-process — no subprocess, no JSON re-parse, and
      // no exposure to `io.cjs`'s `@file:` overflow protocol (which only applies to the
      // rendered-string envelope this path never touches).
      const capId = (ofRun ? ofRun.capId : parsedFlags['cap-id']) || '';
      const point = (ofRun ? ofRun.point : parsedFlags.point) || '';
      // The context the step runs in, as `loop render-hooks --context` takes it; without the flag, the phase loop.
      // A run record of code-review is always of a phase.
      const context = ofRun ? undefined : parsedFlags.context;
      if (typeof context === 'string' && !loopResolver.RENDER_CONTEXT_VALUES.includes(context)) {
        error(`--context must be one of ${loopResolver.RENDER_CONTEXT_VALUES.join(', ')} (got ${JSON.stringify(context)}); the phase context is the absence of --context`, ERROR_REASON.USAGE);
        return;
      }
      let trait = false;
      if (capId && point) {
        try {
          const { resolveActiveHooksForPoint } = loopResolver;
          const { activeHooks } = resolveActiveHooksForPoint(ctx, point, typeof context === 'string' ? { context } : {});
          trait = activeHooks.some((h) => h && h.capId === capId && h.supportsReviewerLanes === true);
        } catch (e) {
          process.stderr.write(`Warning: reviewer-lane trait resolution failed for --cap-id ${capId} --point ${point}: ${printableArg(e && e.message ? e.message : String(e))} — treating as not enabled.\n`);
          trait = false;
        }
      } else if (capId || point) {
        // #4209 RQ-03: exactly one of the two was passed — a caller with NO capability-step
        // context at all (neither flag) is the legitimate, silent no-op documented above, but a
        // caller that named a capability without its point (or vice versa) is misconfigured, not
        // opted out, and that must not look identical to a correct opt-out on the wire.
        process.stderr.write(`Warning: --cap-id and --point must both be given to resolve the reviewer-lane trait (got --cap-id=${JSON.stringify(capId)} --point=${JSON.stringify(point)}) — treating as not enabled.\n`);
      }
      // No piped stdin (interactive TTY): fail closed to empty paths instead of blocking
      // indefinitely on a TTY EOF the caller never sends.
      let stdinPaths = '';
      if (!ofRun && !process.stdin.isTTY) {
        try { stdinPaths = fsx.readFileSync(0).toString('utf8'); } catch { stdinPaths = ''; }
      }
      const paths = ofRun ? ofRun.paths : stdinPaths.split('\n').map((s) => s.trim()).filter(Boolean);

      // Reuse the exact effort-aware, per-lane plan `plan` builds above (DISP-03: "planned
      // through the existing `review-lane plan` interface") rather than the interpreter's
      // simpler default plan callback, which does not resolve per-host effort.
      const planFn = (lane, laneCtx) => {
        const effort = effortFor(lane);
        return resolveLanePlan({
          lane, configGet: laneCtx.configGet, runDir: laneCtx.runDir, repoRoot: laneCtx.repoRoot,
          effortArgs: effort.argv, effortValue: effort.value,
        });
      };

      const runnerDeps = buildLaneRunnerDeps();
      const invokeFn = async (lane, plan) => {
        const consentedHost = consentedHostOf(lane);
        // DISP-04/05: every selected lane is invoked through this SAME `runner.runLane` seam
        // `invoke` uses, exactly once (the interpreter's own for-loop over `selection.selected`
        // never revisits a slug).
        return runner.runLane(plan, runnerDeps, { consentedHost, capabilityId: lane.capabilityId, explicitlyRequested: true, repoRoot });
      };

      // `resolveReviewerSelection` only selects an explicit flag present in `detected`
      // (ADR-2782 D4: absent-safe governs discovery, never explicit selection — a slug the
      // roster does not declare is rejected here as an explicit-selection error). REAL
      // host availability (is the CLI actually installed?) is a separate, already-owned
      // check inside `runner.runLane`'s `probeLane` at invoke time below — duplicating a
      // second `command -v` probe here would let the two disagree about what "available"
      // means, which is the exact defect class `resolveSpawnBinary` was consolidated to
      // prevent (#3275).
      //
      // GUARDED ON explicitFlags.length, not unconditional: `resolveReviewerSelection`'s
      // precedence chain (explicit > --all > review.default_reviewers > all detected) ends,
      // when none of the first three apply, in `selected = [...detected]` — the SAME
      // "no flags means every detected reviewer" default `/gsd:review` intentionally uses.
      // Source review's COMP-01 contract is the opposite: no reviewer-lane flag means inert,
      // unchanged from before #4209. Passing a non-empty
      // `detected` unconditionally would silently opt every dispatch-step call with no
      // `--explicit` into planning+invoking the WHOLE roster via that fallback branch. An
      // empty `detected` when nothing was asked for makes that fallback resolve to
      // `[...[]]` = `[]`, so `dispatchReviewerLanes` hits its own `NO_LANES_SELECTED`
      // early-return before any plan/invoke call — the same fast, inert no-op the caller
      // gets from an absent `supportsReviewerLanes` trait.
      const rosterSlugs = explicitFlags.length > 0 ? [...laneBySlug.keys()] : [];

      let dispatched = false;
      const dispatchResult = await dispatchReviewerLanes(
        {
          trait,
          selection: { explicitFlags, detected: rosterSlugs, lanes: mergedLanes },
          repoRoot,
          paths,
          depth,
          baseSha,
          runDir,
        },
        {
          getLane: (slug) => laneBySlug.get(slug),
          configGet,
          plan: planFn,
          invoke: invokeFn,
        },
      ).then((result) => { dispatched = true; return result; })
        // A run folder that no evidence will name does not stay behind.
        .finally(() => { if (ofRun && !dispatched) require('./lib/review-run.cjs').dropLaneRun(ofRun); });
      if (ofRun) require('./lib/review-run.cjs').laneReport(ofRun, dispatchResult);
      else output(dispatchResult, raw);
      return;
    }

    const plans = chosen.map((slug) => {
      const lane = laneBySlug.get(slug);
      if (!lane) return { slug, ok: false, reason: 'malformed_lane', detail: 'no such declared lane' };
      // Per-lane isolation. resolveLanePlan is documented total, but this map is the seam where a
      // single throw would take down EVERY selected lane rather than the one that is malformed —
      // and "a cross-AI review that silently drops a lane" is the failure this epic exists to end,
      // so losing all of them to one bad manifest is strictly worse. Belt and braces on purpose.
      let r;
      try {
        const effort = effortFor(lane);
        r = resolveLanePlan({ lane, configGet, runDir, repoRoot, effortArgs: effort.argv, effortValue: effort.value });
      } catch (e) {
        return { slug, ok: false, reason: 'malformed_lane', detail: `resolver threw: ${e && e.message ? e.message : String(e)}` };
      }
      if (!r.ok) return { slug, ok: false, reason: r.reason, detail: r.detail };
      const laneCap = capFor(lane);
      return {
        slug,
        ok: true,
        section: lane.reviewsSection,
        transport: r.plan.transport,
        promptBudget: laneCap.cap,
        promptCapSource: laneCap.source,
        contextWindowTokens: laneCap.contextWindowTokens,
        promptPath: r.plan.transport === 'spawn' ? r.plan.stdin : r.plan.promptPath,
        plan: r.plan,
      };
    });

    if (sub === 'plan') {
      output(plans.map(({ plan, ...rest }) => rest), raw);
      return;
    }

    if (sub !== 'invoke') {
      error(REVIEW_LANE_USAGE);
      return;
    }

    const slug = parsedFlags.slug;
    const entry = plans.find((p) => p.slug === slug);
    if (!entry || !entry.ok) {
      output({ slug, ok: false, reason: entry ? entry.reason : 'malformed_lane', detail: entry ? entry.detail : 'unknown lane' }, raw);
      return;
    }

    // EVERY spawn bounded — `DEFECT.UNBOUNDED-SUBPROCESS` (CONTEXT.md:772). A frozen sync spawn
    // cannot be interrupted by --test-force-exit and hangs a whole CI chunk to its 10-minute kill.
    const deps = buildLaneRunnerDeps();

    // ADR-1517 reviewer instances resolve THROUGH a lane rather than being lanes themselves
    // (ADR-2782 D8), so they reuse this seam with three substitutions instead of duplicating the
    // lane's invocation. Everything the lane declares — probe, channels, timeout, empty-output
    // policy, handler — then applies to the instance unchanged, which is the whole reason to route
    // them here: a cross-cutting fix reaches instances for free.
    const asIdentity = parsedFlags.as || null;
    const instanceModel = parsedFlags.model || null;
    const instanceAgent = parsedFlags.agent || null;

    if (asIdentity) {
      // Write under the INSTANCE name so two instances of one adapter never overwrite each other.
      const safe = String(asIdentity).replace(/[^A-Za-z0-9._-]/g, '-');
      entry.plan.reviewPath = `${runDir.replace(/\/+$/, '')}/gsd-review-${safe}.md`;
      entry.plan.errPath = `${runDir.replace(/\/+$/, '')}/gsd-review-${safe}.err`;
      if (entry.plan.transport === 'spawn' && entry.plan.outputTarget.kind === 'file') {
        // A file-arg lane names its output inside argv; retarget both together or the runner reads
        // the lane's file while the tool writes the instance's.
        const old = entry.plan.outputTarget.path;
        entry.plan.argv = entry.plan.argv.map((a) => (a === old ? entry.plan.reviewPath : a));
        entry.plan.outputTarget = { kind: 'file', path: entry.plan.reviewPath };
      }
    }

    // The instance's own model replaces whatever the lane resolved from config. Opaque
    // pass-through: it reaches the tool as one argv element and is never shell-interpolated.
    //
    // Done by RE-RESOLVING with an overridden config rather than by patching argv afterwards. A
    // post-hoc splice has to guess where the flag belongs when the lane resolved no model at all
    // (the placeholder expanded to nothing, so there is no position to find), and guessing puts it
    // before a subcommand — `opencode --model M run …`, the same defect the argv template exists to
    // prevent. Re-resolving lets the lane's own `{{model}}` placeholder decide the position.
    if (instanceModel) {
      const lane = laneBySlug.get(entry.slug);
      const key = lane && lane.modelConfigKey;
      // A lane that declares NO model key accepts no model override at all (`cursor`, `qwen`,
      // `coderabbit`). `review.reviewer_instances` validates that `cli` is a known slug but never
      // that the slug accepts a model, so a user can configure {"cli":"cursor","model":"gpt-5"},
      // get a clean config-set and a clean run, and never learn their model was ignored. Say so —
      // a review silently produced by a different model than the one configured is exactly the
      // "looked like it worked" failure this epic exists to end.
      if (!key) {
        process.stderr.write(
          `reviewer instance model '${instanceModel}' ignored: lane '${entry.slug}' accepts no ` +
          `model override (it declares no modelConfigKey). The review will use the CLI's own default.\n`,
        );
      }
      const instanceEffort = effortFor(lane);
      const overridden = resolveLanePlan({
        lane,
        configGet: (k) => (key && k === key ? instanceModel : configGet(k)),
        runDir,
        repoRoot,
        effortArgs: instanceEffort.argv,
        effortValue: instanceEffort.value,
      });
      if (overridden.ok) {
        // Preserve any instance retargeting already applied above.
        const { reviewPath, errPath } = entry.plan;
        entry.plan = overridden.plan;
        if (asIdentity) {
          entry.plan.reviewPath = reviewPath;
          entry.plan.errPath = errPath;
          if (entry.plan.transport === 'spawn' && entry.plan.outputTarget.kind === 'file') {
            const old = entry.plan.outputTarget.path;
            entry.plan.argv = entry.plan.argv.map((a) => (a === old ? reviewPath : a));
            entry.plan.outputTarget = { kind: 'file', path: reviewPath };
          }
        }
      }
    }

    // `--agent` is OpenCode's native subagent flag and is honoured only by adapters that have the
    // concept; ignored elsewhere rather than passed to a tool that would reject it.
    if (instanceAgent && entry.slug === 'opencode' && entry.plan.transport === 'spawn') {
      const runIdx = entry.plan.argv.indexOf('run');
      const insertAt = runIdx === -1 ? 0 : runIdx + 1;
      entry.plan.argv = [
        ...entry.plan.argv.slice(0, insertAt),
        '--agent',
        instanceAgent,
        ...entry.plan.argv.slice(insertAt),
      ];
    }

    // `--prompt-file` lets the caller substitute a different prompt (a section subset, say). Applied
    // to whichever channel this lane actually reads from (stdin, argv, an argv-embedded file
    // reference, or the http promptPath), so one flag serves every lane (#5049). It is no longer a
    // trim hand-off: nothing in review.md trims a prompt to fit a lane since #4559.
    const promptOverride = parsedFlags['prompt-file'] || null;
    if (promptOverride) {
      entry.plan = applyPromptOverride(entry.plan, promptOverride, repoRoot);
    }

    // #4559: refuse, never trim. Measure the prompt this lane would actually receive — the file
    // the RESOLVED plan reads (stdin file, or the plan's prompt path for argv / argv-file-ref /
    // http lanes; `--prompt-file` already retargeted the plan above) — against its cap BEFORE any
    // consent lookup, probe or spawn. An unreadable file is not a refusal: the runner reports its
    // own error for it. The decision itself lives in `refuseIfOverCap`; this only does the IO.
    {
      const plannedPrompt = entry.plan.transport === 'spawn' && entry.plan.stdin
        ? entry.plan.stdin
        : entry.plan.promptPath;
      let promptText = null;
      try {
        promptText = fs.readFileSync(plannedPrompt || artifactPaths(runDir, entry.slug).promptPath, 'utf8');
      } catch { promptText = null; }
      if (promptText !== null) {
        const refused = refuseIfOverCap({
          lane: laneBySlug.get(entry.slug),
          estimatedTokens: estimateTokens(promptText),
          configGet,
        });
        if (refused) {
          const reviewPath = entry.plan.reviewPath;
          let stubWritten = true;
          try {
            const seam = require('./lib/shell-command-projection.cjs');
            seam.platformEnsureDir(path.dirname(reviewPath));
            seam.platformWriteInPlaceSync(reviewPath, renderPromptRefusalStub(entry.slug, refused.detail), 'utf8');
          } catch (e) {
            stubWritten = false;
            process.stderr.write(
              `review-lane invoke: could not write the refusal stub to ${reviewPath}: ` +
              `${e && e.message ? e.message : String(e)}\n`,
            );
          }
          output({
            slug: entry.slug,
            ok: false,
            reason: refused.reason,
            detail: refused.detail,
            reviewPath,
            stubWritten,
            refusal: refused.refusal,
          }, raw);
          return;
        }
      }
    }

    // ADR-2782 D5 rule 4: re-resolve the consented destination at INVOCATION. `undefined` (no
    // consent record, or a record predating rule 1) means "nothing to compare" and ALLOWS — a
    // first-party lane ships inside the SHA-pinned distribution and is never consent-gated, so
    // denying on absence would break every existing local-model user.
    const chosenLane = laneBySlug.get(entry.slug);
    const consentedHost = consentedHostOf(chosenLane);

    const result = await runner.runLane(entry.plan, deps, {
      consentedHost,
      capabilityId: chosenLane.capabilityId,
      explicitlyRequested: parsedFlags.explicit,
      repoRoot,
    });
    output(result, raw);
  }

  function routeNormalizeTestCommand({ args, cwd, raw, error, ctx }) {
    // #1857: rewrite a resolved test command to a one-shot form so a
          // watch-mode runner (vitest/jest) cannot hang a verification gate. Shared
          // by the regression gate and the post-merge gate. args[1] is the raw
          // resolved command; --cwd (already parsed into `cwd`) locates package.json.
          parseNamedArgsOrExit(args, specFor('normalize-test-command'), error);
          const testCommandNormalizer = require('./lib/normalize-test-command.cjs');
          testCommandNormalizer.cmdNormalizeTestCommand(ctx, args[1]);
  }

  function routeResolvePackageManager({ args, cwd, ctx }) {
    parseNamedArgsOrExit(args, specFor('resolve-package-manager'), error);
    // #5346: the gates' no-configured-command fallback asks here for the
    // project's package manager (packageManager field, then lockfile, else npm).
    // args[1] is the script name; --cwd (already parsed into `cwd`) locates package.json.
    require('./lib/normalize-test-command.cjs').cmdResolvePackageManager(ctx, args[1]);
  }

  function routeDispatchShouldFlatten({ args, cwd, raw, error }) {
    const parsed = parseNamedArgsOrExit(args, specFor('dispatch-should-flatten'), error);
    // #1708 / #853: typed query replacing the `RUNTIME === 'codex'` prose rule.
          //
          // Resolves the current runtime (GSD_RUNTIME > config.runtime > per-install
          // .gsd-runtime marker > 'claude'),
          // looks up registry.runtimes[id].runtime.hostIntegration.dispatch, and
          // calls shouldFlattenDispatch(dispatch) from host-integration.cjs.
          //
          // Fail-closed: any unknown runtime, missing dispatch, or thrown error
          // yields `true` (inline — the always-safe default).
          //
          // Output:
          //   --raw   → prints exactly `true` or `false`
          //   --json  → prints { runtime, shouldFlatten, dispatch }
          //   default → same as --raw
          try {
            // Resolve runtime using the same precedence as `config-get runtime`.
            const { resolveRuntime } = require('./lib/runtime-slash.cjs');
            const runtimeId = resolveRuntime(cwd);

            // Look up dispatch from the capability registry.
            const registry = require('./lib/capability-registry.cjs');
            const runtimeEntry = registry.runtimes != null
              ? registry.runtimes[runtimeId]
              : null;
            const dispatch = runtimeEntry?.runtime?.hostIntegration?.dispatch ?? null;

            // Call shouldFlattenDispatch from host-integration.cjs.
            const hostIntegration = require('./lib/host-integration.cjs');
            const shouldFlat = dispatch !== null
              ? hostIntegration.shouldFlattenDispatch(dispatch)
              : true; // fail-closed: unknown runtime → inline

            if (parsed.json) {
              output({
                runtime: runtimeId,
                shouldFlatten: shouldFlat,
                dispatch: dispatch,
              }, raw);
            } else {
              // --raw or default: print exactly true or false
              process.stdout.write(shouldFlat ? 'true' : 'false');
            }
          } catch {
            // Fail-closed on any error: inline is always safe.
            process.stdout.write('true');
          }
  }

  /**
   * #3737 — strict read of the project-level worktree opt-out from
   * `.planning/config.json`. True ONLY when `workflow.use_worktrees` is the
   * boolean `false`; an absent key, unreadable/malformed config, or any
   * non-boolean value (including the string "false") degrades to false —
   * worktrees are ON by default, so the degraded answer is "not opted out".
   * Direct file read, deliberately NOT loadConfig: this resolver backs
   * sentinel writes and must never trigger config normalization/rewrites
   * (same discipline as resolveDispatchIsolationDecision's resolveRuntime
   * comment above). Never throws.
   */
  function projectWorktreesOptedOut(ctx) {
    // #3972: single owner — planning-workspace's worktreesOptedOut ladder
    // (scoped own-key, root inheritance under the ws gate, strict === false).
    // Kept as a local name so routeDispatchIsolation's call sites read the
    // same as they did in #3938/#3963; the logic itself now lives beside
    // planningDir/planningRoot where every isolation surface can share it.
    try {
      const { worktreesOptedOut } = require('./lib/planning-workspace.cjs');
      return worktreesOptedOut(ctx);
    } catch {
      return false;
    }
  }

  /**
   * #4222 — re-derive the #683 worktree base-check degrade in-process, the
   * same way `projectWorktreesOptedOut` re-derives the #3737 opt-out: the
   * one evaluation `worktree base-check` (a sibling subcommand of this file)
   * performs, reached through the shared `evaluateWorktreeBaseDegradeForCwd`
   * so the resolver and the CLI subcommand can never disagree on the fork
   * base. True only when the evaluation ran and said `shouldDegrade`; a
   * mode this check does not apply to (`none`), an unbuilt runtime lib, or
   * any thrown error degrades to false — "no degrade re-derived", which
   * leaves the workflow's own shell-computed `--force-isolation none` as the
   * record exactly as before this fix. Never throws.
   */
  function baseCheckDegrades(cwd, isolationMode) {
    try {
      // #4630 child 1 — the base-check subset is READ FROM THE OWNER, not
      // re-stated here. Loaded inside this existing `try`, beside
      // worktree-base-ref.cjs, so an unbuilt runtime lib takes the same
      // warn-and-`false` fallback the evaluation itself does; there is
      // deliberately no catch-side literal, which would be a fresh copy of
      // the very thing the seam removes.
      const { isBaseCheckIsolationMode } = dispatchIsolationOwner();
      if (!isBaseCheckIsolationMode(isolationMode)) return false;
      const { evaluateWorktreeBaseDegradeForCwd } = require('./lib/worktree-base-ref.cjs');
      const evaluation = evaluateWorktreeBaseDegradeForCwd(cwd, isolationMode);
      // #4734 landed after #4232 closed and flipped the verified
      // no-git-repository case from `shouldDegrade: false` to `true`. That is
      // right for the GUARD — a non-git root can never host a harness worktree,
      // and #4734's own fallback already allows the flag-less dispatch there —
      // but it is not a BASE CHECK: there is no HEAD to compare against a fork
      // base, so the resolver has re-derived nothing. Recording it here would
      // make the resolver the second owner of #4734's decision and would flip
      // the recorded isolation of every non-git project root. Left to the
      // guard. `headAbsenceVerified === true` is git's definitive "no
      // repository" answer (exit 128) and is set by no other outcome; the
      // indeterminate `head-unresolvable` degrade is deliberately NOT caught
      // here, because failing closed on an indeterminate answer is #3050's
      // rule and still applies.
      if (evaluation.headAbsenceVerified === true) return false;
      return evaluation.shouldDegrade === true;
    } catch {
      return false;
    }
  }

  function routeDispatchIsolation({ args, cwd, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('dispatch-isolation'), error);
    readPromptFileArg(parsed, cwd, ctx.worktreeRoot, 'dispatch-isolation');
    const answer = decideAndRecordDispatch({ parsed, cwd, ctx });
    if (parsed.json) {
      output(answer.json, raw);
    } else {
      process.stdout.write(answer.json.isolation);
    }
  }

  /**
   * One `dispatch-isolation` query: resolve, record what the guards read, and answer. `check dispatch-gate` (#7888)
   * asks and records through it too, so both write the same record.
   */
  function decideAndRecordDispatch({ parsed, cwd, ctx }) {
    // #2584 Phase 3 (#2627): typed query exposing the negotiated
    // `dispatch.isolation` to the execute-phase wave scheduler, so the
    // scheduler branches on a declared capability instead of on a runtime id.
    // Direct sibling of `dispatch-should-flatten` above, which exists (#1708 /
    // #853) for exactly this reason — it replaced a `RUNTIME === 'codex'`
    // prose rule.
    //
    // Resolves the current runtime (GSD_RUNTIME > config.runtime > per-install
    // .gsd-runtime marker > 'claude'),
    // reads registry.runtimes[id].runtime.hostIntegration.dispatch.isolation,
    // and validates it against the closed vocabulary.
    //
    // Fail-closed: unknown runtime, missing/undeclared/out-of-vocabulary value,
    // or any thrown error yields `none` — sequential execution, never an
    // unsafe parallel path (ADR-1239, "Fail-closed").
    //
    // Output:
    //   --raw   → prints exactly harness-worktree | orchestrator-worktree | none
    //   --json  → prints { runtime, executorRuntime, isolation, exec, harnessFlag,
    //             fallback, held, decidedAt }
    //   default → same as --raw
    //
    // `held` is true when a plain query is holding a recorded degrade (#4561,
    // below); `isolation` is then that degrade's `none`, unless the plan goes to
    // another runtime (#6303, below), and `decidedAt` the epoch ms it was
    // decided (null whenever `held` is false).
    //
    // `exec` is the resolved orchestratorExec argv/cwd shape, present only for
    // `orchestrator-worktree`. It requires `--cwd-target` (the GSD-created
    // worktree path) and optionally `--prompt`; without a target there is
    // nothing to bind, so `exec` is null.
    //
    // #3045 CORE REDESIGN: this is now the SOLE resolver of "what isolation
    // applies to this dispatch", and — as an unconditional side effect — it
    // PERSISTS that resolved decision (mode + harnessFlag + phase/plan
    // identifiers, written together in one atomic write) to the sentinel the
    // guard hooks read. Previously the sentinel was written by prose-gated
    // shell blocks in `executor-isolation-dispatch.md` that a model was told
    // to "read and run" — a prose-gated writer for a guard against
    // prose-gated values is the same defect class the guard exists to close.
    // The workflow MUST call this query to learn ISOLATION at all, so
    // recording here is structurally unskippable. `--phase`/`--plan` are
    // optional identifiers threaded through from the caller (workflow shell
    // variables); `--force-isolation <mode>` lets a caller that has
    // additional context this resolver cannot see (the #2474 per-plan
    // submodule intersection, computed in shell in
    // `per-plan-worktree-gate.md`) override the naturally-resolved mode
    // while still going through this single write path. `--renew-held <ms>`,
    // beside `--force-isolation none`, marks that write as a dispatch site
    // following a held degrade rather than deciding a new one, and carries the
    // held answer's own `decidedAt` (#4904). Best-effort: a
    // sentinel write failure here must never fail the wave.
    // #7876: it shows as one warning line on stderr.
    let recordFailure = null;
    const decision = resolveDispatchIsolationDecision({ parsed, cwd });
    const runtimeId = decision.runtimeId;
    let { isolation, exec, harnessFlag } = decision;

    // `--force-isolation <mode>` overrides the naturally-resolved mode with
    // context this resolver has no way to see on its own (e.g. the #2474
    // per-plan submodule intersection). Invalid/unrecognized values are
    // ignored rather than erroring — this is a best-effort recording call,
    // not a hard usage gate. Forcing to 'none' clears harnessFlag/exec since
    // neither applies to sequential dispatch.
    const forcedIsolation = parsed['force-isolation'];
    // Decided once: the hold and the record's provenance below read it too.
    const forcedApplied = dispatchIsolationOwner().isDispatchIsolation(forcedIsolation);
    if (forcedApplied) {
      isolation = forcedIsolation;
      if (isolation === 'none') {
        harnessFlag = null;
        exec = null;
      }
    }

    const phaseArg = parsed.phase || null;
    const planArg = parsed.plan || null;

    // #3737: the project-level opt-out (workflow.use_worktrees === false) is
    // decided HERE, before the sentinel write — not only in the workflow
    // shell blocks that run after this resolve. Pre-fix, any plain re-query
    // (config re-read, wave transition, second plan dispatch) re-persisted
    // the naturally-resolved host capability over the `--force-isolation
    // none` record the dispatch-isolation reference mandates, and the guard
    // then denied the sequential dispatch the config explicitly asked for.
    // Applied AFTER --force-isolation so the documented rule holds: the
    // opt-out wins on every host, over both the natural resolution and any
    // force. Strict `=== false`: the default is worktrees ON, so an absent
    // key, an unreadable/malformed config, or a non-boolean value degrades
    // to "not opted out" (mirrors readConfigJsonBoolean's no-coercion
    // discipline in lib/init.cjs).
    if (projectWorktreesOptedOut(ctx)) {
      isolation = 'none';
      harnessFlag = null;
      exec = null;
    }

    // #6303 (ADR-3711): a plan that declares `executor_runtime` resolves to the target runtime's
    // exec when the gate and every precondition hold, else to `fallback` (one reason) with the host
    // decision untouched. The single sentinel write below records whichever decision stands. A query
    // that holds a caller's `none` (#4904, below) writes no decision record, and its stdout and --json
    // still carry the foreign dispatch resolved here: the hold governs what the guards read, and a
    // foreign plan is launched as a process the guards do not see.
    const cross = resolveCrossRuntimeDispatch({ ctx, parsed, hostRuntimeId: runtimeId });
    const foreign = cross.isolation !== null;
    if (foreign) {
      isolation = cross.isolation;
      exec = cross.exec;
      harnessFlag = null;
    } else if (cross.fallback) {
      process.stderr.write(`note: plan ${planArg} declares executor_runtime${cross.executorRuntime ? ` '${cross.executorRuntime}'` : ''} but is dispatched on the host (${cross.fallback}).\n`);
    }

    // #4222: the #683 worktree base-check degrade is re-derived here for the
    // RECORDED decision, as #3737 re-derives the opt-out above, so a plain
    // re-query re-derives `none` instead of re-persisting the host capability
    // over the degrade the shell recorded. It reads live git state each time it
    // runs, so nothing is sticky. It reaches the sentinel only, never stdout:
    // stdout is the host capability the dispatch sites branch on, and they
    // fail closed on an unguarded `none`. It applies after --force-isolation,
    // as #3737 does, because the harness forks from the diverged base whatever
    // the caller asked. A query that carries `--plan`, even with an empty
    // value, does not re-derive it: that write is a plan's record (ADR-4630
    // Decision 2, "A plan-scoped write does not re-derive the base check").
    const heldDegrade = !forcedApplied
      ? heldDegradeRecord(cwd, { phase: phaseArg, plan: planArg })
      : null;
    // WHAT A HELD QUERY REFRESHES (#4904 review 2026-11-17, option (c)): no
    // decision record, so neither the hold nor the guards' ten-minute window
    // moves; only the executor identity it derives, to its own scope's
    // identity record, which the guards' classification (isExecutorDispatch)
    // unions with the decision records. If that write cannot land, the query
    // still holds and writes no decision record: the caller's `none` stands.
    // While any hold-eligible record is among those read, the guards' reader
    // fails classification closed in the write-stopping states ADR-4630 lists
    // (a transient I/O error leaves no trace); the state ends once no such
    // record remains, ten minutes after the latest one's `decided_at` at the
    // latest. A decision write removes its scope's identity record. Decided
    // before the #4222 re-derivation below, so a query that stops holding
    // re-derives (ADR-4630 Decision 2, "A held query refreshes executor identity").
    let truncatedRecord = false;
    const warnDropped = (dropped) => {
      truncatedRecord = true;
      process.stderr.write(`warning: dispatch-isolation phase ${phaseArg}: executor_types capped at 64 names or did not fit the record; names left out: ${dropped.join(', ')} (#6213)\n`);
    };
    const warnUnrecorded = (error) => {
      recordFailure = error ? printableArg(String(error)) : 'no reason given';
      // The text of a file system error holds paths: show control characters escaped, on one line.
      process.stderr.write(`warning: dispatch-isolation: the decision was not recorded${error ? ` (${printableArg(String(error))})` : ''}; an older record can stay in force\n`);
    };
    if (heldDegrade !== null) {
      const identity = writeExecutorIdentityRecord(cwd, {
        phase: phaseArg, plan: planArg,
        executorType: planArg ? deriveRecordedExecutor(ctx, phaseArg, planArg).resolved : null,
        executorTypes: planArg ? [] : deriveRecordedExecutorTypes(ctx, phaseArg, planArg),
      });
      if (identity.recorded) {
        if (identity.dropped.length > 0) warnDropped(identity.dropped);
      } else {
        process.stderr.write('warning: dispatch-isolation: could not record executor identity for a held decision; the decision stands unchanged (#4904)\n');
      }
    }
    let recordedIsolation = isolation;
    let recordedHarnessFlag = harnessFlag;
    // `plan` is a bareEmptyFlags member of the verb's spec (src/cli-surface.cts),
    // so a bare `--plan` reads '' and only an absent flag reads null.
    if (recordedIsolation !== 'none' && parsed.plan === null && heldDegrade === null && baseCheckDegrades(cwd, recordedIsolation)) {
      recordedIsolation = 'none';
      recordedHarnessFlag = null;
    }

    // #4561: a PLAIN query holds a fresh, in-scope `none` a caller recorded
    // instead of overwriting it. Three dispatch sites compute a degrade the
    // resolver cannot re-derive (the gate's single-agent fallback, the #2474
    // per-plan submodule intersection, execute-plan's Pattern B segments) and
    // record it with `--force-isolation none`; a later plain query used to
    // re-persist the host capability over it, and the guard then denied the
    // sequential dispatch (#4222's race). A forced write always records. A
    // plain query holds a record that is fresh, well-formed, `none`, decided by
    // the caller less than ten minutes ago (`decided_at`), and equal to every
    // scope identifier the query names. A held query prints `none`, `held: true`
    // under --json and no `harnessFlag` or `exec`, unless its plan goes to
    // another runtime (#6303). The hold is consulted on every plain query, even
    // one deriving `none` itself, so a caller's record is never re-owned as
    // `resolver`. The read-then-write takes no lock. ADR-4630 Decision 2.

    // Side-effect write (#3045 CORE REDESIGN): it never changes this query's
    // stdout and never throws. Provenance names who produced the recorded
    // VALUE: the #3737 opt-out and the #4222 degrade run after --force-isolation
    // and can overrule it, and a `none` they substitute is the resolver's own,
    // so the record is the caller's only when it records exactly what was forced.
    const decidedBy = forcedApplied && recordedIsolation === forcedIsolation ? 'caller' : 'resolver';
    // `--renew-held <ms>` (#4904): a dispatch site re-recording the
    // `none` its own plain query reported as held passes that answer's
    // `decidedAt`, so the record keeps the decision it followed and the hold
    // does not outlive the degrade that started it. The value comes from the
    // answer the site acted on, never from the file at write time: by then the
    // file can hold another plan's record, whose time is not this hold's.
    // Honoured only for a caller-owned forced `none` and a non-negative
    // integer; anything else is a fresh decision. The reader clamps it to the
    // write time, so it cannot run past the write time (a forced `none`).
    const decidedAt = decidedBy === 'caller' && recordedIsolation === 'none'
      ? dispatchIsolationOwner().parseRenewHeldMs(parsed['renew-held'])
      : null;
    if (heldDegrade === null) {
      try {
        const written = writeDispatchIsolationSentinel(cwd, {
          isolation: recordedIsolation, harnessFlag: recordedHarnessFlag, phase: phaseArg, plan: planArg, decidedBy, decidedAt,
          ...(foreign ? { producer: 'dispatch-isolation', executorRuntime: cross.executorRuntime } : {}),
          // #6213: a plan-scoped record names its own executor (`executor_type`); a phase-level record
          // (no plan) names every routable hinted executor of its phase (`executor_types`). A held query
          // does not reach this write; it refreshes identity through writeExecutorIdentityRecord above.
          executorType: deriveRecordedExecutor(ctx, phaseArg, planArg).resolved,
          executorTypes: planArg ? null : deriveRecordedExecutorTypes(ctx, phaseArg, planArg),
        });
        if (written.droppedExecutorTypes) warnDropped(written.droppedExecutorTypes);
        // #7876: a failed write keeps the exit status and stdout, so stderr is where it shows.
        if (written.recorded === false) warnUnrecorded(written.error);
        if (written.keyedFailed) {
          // #7888: the guards read this record for the phase, so the dispatch gate counts it as not written.
          recordFailure = 'the record for this phase or plan was not saved';
          process.stderr.write(`warning: dispatch-isolation: ${recordFailure}\n`);
        }
      } catch (err) {
        // writeDispatchIsolationSentinel already swallows its own errors into
        // a { recorded: false } result; this catch is defense in depth only.
        warnUnrecorded(err && err.message);
      }
    }

    const held = heldDegrade !== null;
    // A held foreign dispatch keeps the target runtime's answer (see the #6303 block above).
    if (held && !foreign) {
      isolation = 'none';
      harnessFlag = null;
      exec = null;
    }
    return {
      recordFailure,
      json: { runtime: runtimeId, executorRuntime: cross.executorRuntime, isolation, exec, harnessFlag, fallback: cross.fallback, held, decidedAt: held ? (heldDegrade.decidedAt ?? null) : null, ...(truncatedRecord ? { executor_types_truncated: true } : {}) },
    };
  }

  /**
   * #7888 `check dispatch-gate [--phase <id>] [--single-agent] [--host-only] [--commit-paths <file>...]`: one verdict for
   * a dispatch, decided by src/dispatch-isolation.cts and recorded through the same query the guards' record comes from.
   * An answer it cannot read blocks. `--host-only` writes no record.
   */
  function routeDispatchGate({ args, cwd, raw, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('check.dispatch-gate'), error);
    const phase = parsed.phase || null;
    const config = () => require('./lib/config-loader.cjs').loadConfig(ctx, { persist: false });
    const query = (extra) => decideAndRecordDispatch({
      parsed: { ...Object.fromEntries(specFor('dispatch-isolation').valueFlags.map((flag) => [flag, null])), phase, ...extra },
      cwd,
      ctx,
    });
    const mustGit = (gitArgs) => {
      const { execGit } = require('./lib/shell-command-projection.cjs');
      const result = execGit(gitArgs, { cwd, timeout: 0 });
      if (result.exitCode !== 0) throw new Error(`git ${gitArgs[0]} failed: ${result.stderr}`);
      return result.stdout;
    };
    const baseCheck = (mode) => require('./lib/worktree-base-ref.cjs').evaluateWorktreeBaseDegradeForCwd(cwd, mode);
    output(dispatchIsolationOwner().decideDispatchGate(
      { singleAgent: parsed['single-agent'] === true, hostOnly: parsed['host-only'] === true, commitPaths: parsed['commit-paths'] || [] },
      {
        configError: () => configReadError(ctx),
        optedOut: () => projectWorktreesOptedOut(ctx) || config().use_worktrees === 'false',
        commitDocs: () => config().commit_docs !== false,
        // Asked first and by itself: the resolution below answers `none` when this throws.
        runtime: () => require('./lib/runtime-slash.cjs').resolveRuntime(cwd),
        resolve: () => {
          // The query records what it resolves, so a host-only question reads the resolver alone.
          if (parsed['host-only'] === true) {
            return { isolation: resolveDispatchIsolationDecision({ parsed: {}, cwd }).isolation, held: false, decidedAt: null };
          }
          const { isolation, held, decidedAt } = query({}).json;
          return { isolation, held, decidedAt };
        },
        record: (isolation, renewHeld) => query({ 'force-isolation': isolation, 'renew-held': renewHeld === null ? null : String(renewHeld) }).recordFailure,
        harnessFlag: () => resolveDispatchIsolationDecision({ parsed: {}, cwd }).harnessFlag,
        baseCheck,
        baseRefIsHead: () => baseCheck('orchestrator-worktree').reason === 'baseref-head',
        pendingFiles: (paths) => {
          const { literalPathspec } = require('./lib/git-base-branch.cjs');
          return mustGit(['status', '--porcelain', '--untracked-files=normal', '--ignored', '--', ...paths.map(literalPathspec)]).trim() !== '';
        },
      },
    ), raw);
  }

  /** Why the project's config cannot be read, or null: a gate that cannot read its input does not pass. */
  function configReadError(ctx) {
    const { planningDir, planningRoot } = require('./lib/planning-workspace.cjs');
    for (const dir of new Set([planningDir(ctx), planningRoot(ctx)])) {
      const file = path.join(dir, 'config.json');
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') return `${file}: ${printableArg(String(err.message))}`;
      }
    }
    return null;
  }

  /**
   * #3673 (ADR-1239 Phase 1) — typed, PURE-READ query exposing the negotiated
   * `dispatch.maxConcurrency` numeric sub-field. Sibling of `dispatch-isolation`
   * above, but — per the #3673 design doc's explicit rejection of a write path
   * for this query — writes NOTHING: no sentinel file, no side effect at all.
   * A read-only capacity lookup for a later (Phase 4) scheduler to consult.
   *
   * Precedence:
   *   1. GSD_DISPATCH_MAX_CONCURRENCY, if it parses as a positive safe
   *      integer → source: "live". A malformed value (non-numeric, zero,
   *      negative, fractional) is treated exactly as if the variable were
   *      unset — it falls through to tier 2, never errors.
   *   2. registry.runtimes[id].runtime.hostIntegration.dispatch.maxConcurrency,
   *      if it is a positive safe integer → source: "descriptor". The
   *      "undocumented" sentinel and any other malformed shape fall through
   *      to tier 3.
   *   3. 1 (the fail-closed floor) → source: "fallback".
   *
   * `isPositiveSafeInteger`, required below from `./lib/host-integration.cjs`,
   * is the SAME exported predicate src/host-integration.cts's
   * negotiateHostCapabilities applies to the descriptor value — applied
   * identically to both the env value and the descriptor value here so the
   * two tiers can never silently disagree on what counts as valid.
   *
   * `reason` names why the WINNING tier (or the fallback) was chosen: "ok" on
   * the happy path (live or descriptor honored), else "missing" (descriptor
   * omitted the field), "undocumented" (descriptor sentinel), "non_integer"
   * (fractional or NaN), "unsafe_integer" (integer but outside
   * Number.isSafeInteger's range), "non_positive" (zero or negative),
   * "non_numeric" (string/object/array/null/boolean), or "unknown_runtime"
   * (no registry entry for the resolved runtime id — resolution itself never
   * throws; failure fails closed to the same fallback tier).
   *
   * Output:
   *   --raw   → prints exactly one positive integer, nothing else
   *   --json  → prints { runtime, capacity, declared, source, reason }
   *   default → same as --raw
   */
  function routeDispatchCapacity({ args, cwd, raw }) {
    const capacityFlags = parseNamedArgsOrExit(args, specFor('dispatch-capacity'), error);
    const answer = resolveDispatchCapacity(cwd);
    if (capacityFlags.json) {
      output(answer, raw);
    } else {
      process.stdout.write(String(answer.capacity));
    }
  }

  /** The answer of `dispatch-capacity`, also printed by `init.quick-batch` (#7888). */
  function resolveDispatchCapacity(cwd) {
    const { UNDOCUMENTED, isPositiveSafeInteger } = require('./lib/host-integration.cjs');

    let runtimeId = null;
    let runtimeEntry = null;
    try {
      const { resolveRuntime } = require('./lib/runtime-slash.cjs');
      runtimeId = resolveRuntime(cwd);
      const registry = require('./lib/capability-registry.cjs');
      runtimeEntry = registry.runtimes != null ? registry.runtimes[runtimeId] : null;
    } catch {
      runtimeEntry = null;
    }
    const declared = runtimeEntry?.runtime?.hostIntegration?.dispatch?.maxConcurrency ?? null;

    let liveValue = null;
    const rawEnv = process.env.GSD_DISPATCH_MAX_CONCURRENCY;
    if (typeof rawEnv === 'string' && rawEnv.trim().length > 0) {
      const parsed = Number(rawEnv.trim());
      if (isPositiveSafeInteger(parsed)) {
        liveValue = parsed;
      }
    }

    let capacity;
    let source;
    let reason;
    if (liveValue !== null) {
      capacity = liveValue;
      source = 'live';
      reason = 'ok';
    } else if (runtimeEntry == null) {
      capacity = 1;
      source = 'fallback';
      reason = 'unknown_runtime';
    } else if (declared === UNDOCUMENTED) {
      capacity = 1;
      source = 'fallback';
      reason = 'undocumented';
    } else if (isPositiveSafeInteger(declared)) {
      capacity = declared;
      source = 'descriptor';
      reason = 'ok';
    } else if (declared === null || declared === undefined) {
      capacity = 1;
      source = 'fallback';
      reason = 'missing';
    } else if (typeof declared !== 'number') {
      capacity = 1;
      source = 'fallback';
      reason = 'non_numeric';
    } else if (!Number.isSafeInteger(declared)) {
      capacity = 1;
      source = 'fallback';
      reason = Number.isInteger(declared) ? 'unsafe_integer' : 'non_integer';
    } else {
      capacity = 1;
      source = 'fallback';
      reason = 'non_positive';
    }

    return { runtime: runtimeId, capacity, declared, source, reason };
  }

  // #3714 follow-up — the dispatch seam gated only on PRESENCE of an explicit
  // pin, never on its VALUE, so an Anthropic-flavored global default
  // (~/.gsd/defaults.json model_overrides["gsd-executor"] = "sonnet"/"opus"/
  // "claude-*") reached `codex exec --model sonnet`: the documented #2310/
  // #2311 400 on a passive-posture host (ADR-1239/ADR-2313). It also let a
  // repo-committed .planning/config.json inject shell-hostile argv (a
  // `-c approval_policy=never` suffix, `$(...)`/`;` command injection,
  // embedded control characters) straight onto exec's argv.
  //
  // This mirrors — deliberately, not by re-derivation — the same VALUE
  // policy bin/install.js's generateCodexAgentToml() already applies to the
  // identical model_overrides["gsd-executor"] config key for the .toml
  // surface (bin/install.js ~3983-4046): trim; a whitespace-only value drops
  // silently (#3241, no warning); an Anthropic-flavored value
  // (isAnthropicFlavoredModel, single-sourced on bin/lib/model-catalog.cjs
  // per #3241 specifically so it cannot diverge across Codex-posture
  // surfaces) drops WITH a warning; a real pin survives verbatim. Two
  // additions beyond the .toml surface, both specific to this seam: the
  // 'inherit' sentinel (case/whitespace-insensitive) is a no-op here already
  // and must stay one, and a value that doesn't look like a model id at all
  // (the injection case above — the .toml surface never had to consider this
  // because TOML string-quoting isn't a shell argv boundary) is dropped with
  // a warning rather than ever reaching child_process argv.
  // Single source of truth for the model-id "allowed characters" notion
  // (#3714 follow-up — "Generative Fix Divergence"): the accept regex
  // (MODEL_ID_CHARSET_RE, used to ADMIT a pin) and the sanitizer keep-class
  // (MODEL_ID_SANITIZE_STRIP_RE, used to RENDER a rejected pin into a
  // warning) are both derived from this one character-class body so they
  // cannot drift apart again the way they already did once (the '@' added
  // for Vertex pins landed in the accept regex but not the sanitizer,
  // rendering "text-bison@002" as "text-bison?002" in the warning). '@' is
  // included for Vertex model-version pins ("text-bison@002",
  // "chat-bison@001"), which are legitimate model ids reachable through a
  // custom model_provider.
  // This body is interpolated raw into BOTH a positive character class
  // (MODEL_ID_CHARSET_RE, `[BODY]`) and a negated one
  // (MODEL_ID_SANITIZE_STRIP_RE, `[^BODY]`) below — only plain characters
  // and `x-y` ranges are safe here. A class metacharacter (`^`, `]`, `\`)
  // would mean different things in the two derived regexes if ever added.
  const MODEL_ID_CHARSET_BODY = 'A-Za-z0-9._:/@-';
  // The first character must be alphanumeric (#3714 hardening): a leading
  // '.', '_', ':', '/', or '@' has no legitimate model-id use case and, for
  // resolveOrchestratorExec's documented role as a GENERAL descriptor→argv
  // seam other hosts may adopt, a leading '@' or '/' is exactly the shape an
  // @-response-file or /-switch parser would key on. The leading-dash shape
  // is enforced separately by LEADING_DASH_RE below — it is NOT relaxed
  // here, since a flag-shaped value ("-c", "--config") must still fail the
  // resolver's own unsafe_leading_dash_model guard path via that dedicated
  // check, not this charset.
  const MODEL_ID_CHARSET_RE = new RegExp(`^[A-Za-z0-9][${MODEL_ID_CHARSET_BODY}]*$`);
  // Keep-class for sanitizing a REJECTED pin before it reaches the warning
  // (a guaranteed-reachable raw-to-TTY sink — the dispatch step runs with no
  // `2>` redirect). Built from the same MODEL_ID_CHARSET_BODY as the accept
  // regex above, so every character the matcher accepts also survives the
  // sanitizer unchanged, and a widened charset can never diverge from its
  // rendering again.
  //
  // This `g`-flagged instance is for internal `.replace()` use ONLY — a
  // `/g` regex is stateful (`.lastIndex` persists across calls) and
  // `.test()` on it alternates true/false/true across repeated calls on the
  // same string, a false-green trap for any test that reaches for `.test()`
  // instead of `.replace()`. To make that trap impossible rather than just
  // documenting it, this `g`-flagged object is never exported; the exported
  // `MODEL_ID_SANITIZE_STRIP_RE` below is a separate, non-global instance
  // built from the same body, safe for `.test()`/`.match()` in tests.
  const MODEL_ID_SANITIZE_STRIP_RE_G = new RegExp(`[^${MODEL_ID_CHARSET_BODY}]`, 'g');
  // Non-global companion of MODEL_ID_SANITIZE_STRIP_RE_G, exported for
  // tests. Do not use with `.replace()` on a value containing more than one
  // disallowed character — it only replaces the first match. Production
  // code must use the `g`-flagged instance above instead.
  const MODEL_ID_SANITIZE_STRIP_RE = new RegExp(`[^${MODEL_ID_CHARSET_BODY}]`);
  // A model id has no legitimate reason to be long; this also keeps a
  // pathological pin away from the Windows argv ceiling (execFileSync aborts
  // if argv > 32,767 chars — CLAUDE.md "Windows ARGV Overflow"). A pin over
  // this length is DROPPED WITH A WARNING like every other rejection, never
  // truncated into argv — a truncated model id is a different model id.
  const MODEL_ID_MAX_LENGTH = 200;
  const _dispatchModelPinDropWarned = new Set();
  function _warnDispatchModelPinDropped(agentName, rawValue, reason) {
    const key = `${agentName}::${rawValue}::${reason}`;
    if (_dispatchModelPinDropWarned.has(key)) return;
    _dispatchModelPinDropWarned.add(key);
    // Sanitize BEFORE truncating: every value that reaches this warning
    // failed the model-id charset test by definition (or, for the
    // over-length case, still only ever contains charset-legal bytes) —
    // sanitizing first catches raw control/escape bytes (ESC, BEL, CSI
    // sequences) using the identity-sanitizing pattern already used for
    // --as at gsd-tools.cjs:1526. Sanitizing before truncating also ensures
    // a truncated escape sequence can never survive (e.g. an SGR sequence
    // cut before its reset, leaving sticky terminal state) — truncation
    // only ever cuts already-safe characters.
    const sanitized = String(rawValue).replace(MODEL_ID_SANITIZE_STRIP_RE_G, '?');
    const safe = sanitized.length > 64 ? `${sanitized.slice(0, 64)}…` : sanitized;
    process.stderr.write(
      `gsd: warning — dispatch model pin for agent "${agentName}" (value "${safe}") ${reason}; ` +
      `dropping it so the spawned executor falls back to the session model.\n`,
    );
  }
  // A value starting with '-' (or '--') is a flag/option shape, not a model
  // id — `-c`, `--config`, `-`, `--`, `-p` are unsafe to hand to
  // resolveOrchestratorExec, whose own `unsafe_leading_dash_model` guard
  // rejects them and fails the WHOLE resolution to `{ ok: false }` ->
  // exec:null -> a FATAL wave abort (the EXEC_OK fail-closed halt of executor-isolation-dispatch.md),
  // even on hosts (e.g. kimi-code) that declare no modelFlag at all and
  // previously ignored the pin entirely. This check MUST run BEFORE
  // MODEL_ID_CHARSET_RE below: the charset is anchored to `[A-Za-z0-9]` at
  // the first character, so every dash-leading value already fails the
  // charset test and would otherwise be swallowed by the generic "unsafe
  // characters" message, losing the more specific and more actionable
  // flag/option diagnosis. Reject here, at the VALUE-policy layer, so a
  // leading-dash value degrades to "no model" like every other rejected
  // shape, instead of reaching a resolver whose failure mode is fatal
  // rather than a graceful drop.
  const LEADING_DASH_RE = /^-/;
  /**
   * Resolve the VALUE policy for an explicit dispatch model pin. `rawValue`
   * is whatever resolveAgentModelOverride(..., null) returned — a string
   * pin, the 'inherit' sentinel, or null/''/undefined for "no explicit pin".
   * Returns the trimmed model string to embed, or `undefined` to emit no
   * --model flag at all. Never throws; never fails closed to an error —
   * every rejection degrades to "no model" (drop-and-warn), matching the
   * documented desired behavior of falling back to the session model rather
   * than aborting the wave.
   */
  function resolveDispatchModelPin(agentName, rawValue, { foreignTarget = false } = {}) {
    if (typeof rawValue !== 'string') return undefined; // not a string -> no model
    const trimmed = rawValue.trim();
    if (trimmed === '') return undefined; // whitespace-only -> no model, no warning (#3241)
    if (trimmed.toLowerCase() === 'inherit') return undefined; // sentinel -> no model, no warning
    const { isAnthropicFlavoredModel } = require('./lib/model-catalog.cjs');
    // #6303: the Anthropic-flavored rule guards a Codex host's passive model posture. A foreign target
    // is chosen by the operator under `execute.models.<runtime>`, and a runtime such as opencode
    // legitimately takes `anthropic/claude-...`, so only the charset, length and leading-dash rules apply.
    if (!foreignTarget && isAnthropicFlavoredModel(trimmed)) {
      _warnDispatchModelPinDropped(agentName, rawValue, 'is an Anthropic-flavored model/alias, not a valid Codex model');
      return undefined;
    }
    if (LEADING_DASH_RE.test(trimmed)) {
      _warnDispatchModelPinDropped(agentName, rawValue, 'looks like a flag/option, not a model id (leading "-")');
      return undefined;
    }
    if (!MODEL_ID_CHARSET_RE.test(trimmed)) {
      _warnDispatchModelPinDropped(agentName, rawValue, 'does not look like a model id (unsafe characters)');
      return undefined;
    }
    if (trimmed.length > MODEL_ID_MAX_LENGTH) {
      _warnDispatchModelPinDropped(agentName, rawValue, `exceeds the maximum model id length (${MODEL_ID_MAX_LENGTH} characters)`);
      return undefined;
    }
    return trimmed;
  }

  // #4561: the closed vocabulary has ONE owner — src/dispatch-isolation.cts,
  // compiled to ./lib/dispatch-isolation.cjs. Previously a hand-written Set,
  // one of eight uncross-checked copies.
  //
  // Loaded on first use, never at module load. This is module scope, so a
  // top-level require ran on EVERY gsd-tools command, and the bootstrap's
  // ensureRuntimeBuild cannot cover the gap: its fast path keys on a single
  // sentinel, so a lib compiled before this module existed reads as built and
  // every command died on a bare `Cannot find module`. Loaded lazily, a
  // command that loads neither this owner nor capability-validator.cjs still
  // runs on such a tree. One that loads either names the `build:lib` remedy:
  // the dispatch-isolation verbs here, and any command that reaches
  // capability-source.cjs or capability-lifecycle.cjs, which require the
  // validator at load, where it raises the same error.
  let _dispatchIsolationOwner;
  function dispatchIsolationOwner() {
    if (_dispatchIsolationOwner === undefined) {
      try {
        _dispatchIsolationOwner = require('./lib/dispatch-isolation.cjs');
      } catch (err) {
        if (err && err.code === 'MODULE_NOT_FOUND' && /dispatch-isolation\.cjs/.test(String(err.message))) {
          throw new Error(
            'gsd-tools: the compiled runtime lib ./lib/dispatch-isolation.cjs is missing — this tree was built '
            + 'before src/dispatch-isolation.cts existed. Run `npm run build:lib` (#4561).',
          );
        }
        throw err;
      }
    }
    return _dispatchIsolationOwner;
  }

  /**
   * Shared, side-effect-free resolution of the negotiated dispatch isolation:
   * runtime (GSD_RUNTIME > config.runtime > per-install .gsd-runtime marker >
   * 'claude') → declared
   * `dispatch.isolation` → harness-flag / orchestrator-exec degrade rules.
   * Extracted (#2486) so `routeDispatchIsolation` (the #3045 recording
   * dispatch path) and `routeInspectDispatchIsolation` (the read-only
   * inspection path) share exactly one negotiation implementation and cannot
   * drift apart. Resolution only — the caller decides whether the decision is
   * recorded to the sentinel.
   */
  function resolveDispatchIsolationDecision({ parsed, cwd }) {
    // Load the owner BEFORE the try below. Its catch turns any failure into a
    // successful `none`, which dispatch-isolation-gate.md reads as "the runtime
    // declares no isolation primitive" (#2652 keeps those distinguishable). A
    // lib built before the owner existed is a failure to resolve, so it must
    // exit non-zero with the build:lib remedy, never answer `none`.
    dispatchIsolationOwner();
    let isolation = 'none';
    let runtimeId = null;
    let exec = null;
    let harnessFlag = null;
    try {
      // Deliberately `resolveRuntime`, NOT `resolveActiveRuntime`/`loadConfig`:
      // loadConfig normalizes and rewrites legacy keys back to disk, and this
      // resolver backs the sentinel-free `inspect-dispatch-isolation` verb,
      // which must never write. resolveRuntime reads config.json directly.
      //
      // KNOWN LIMITATION, tracked separately: resolveRuntime stops at
      // GSD_RUNTIME > config.runtime > 'claude' and does not consult the
      // per-install `.gsd-runtime` marker, so on a non-Claude install whose
      // project config carries no `runtime` key this resolves 'claude'. That is
      // open-gsd/gsd-core#2395 — a pre-existing defect in the canonical
      // resolver, not introduced here, and deliberately NOT fixed in this PR
      // (its blast radius reaches every consumer of that resolver, so it is
      // being handled on its own).
      const { resolveRuntime } = require('./lib/runtime-slash.cjs');
      runtimeId = resolveRuntime(cwd);

      const registry = require('./lib/capability-registry.cjs');
      const runtimeEntry = registry.runtimes != null
        ? registry.runtimes[runtimeId]
        : null;
      const declared = runtimeEntry?.runtime?.hostIntegration?.dispatch?.isolation ?? null;
      if (dispatchIsolationOwner().isDispatchIsolation(declared)) {
        isolation = declared;
      }

      if (isolation === 'harness-worktree') {
        const declaredFlag = runtimeEntry?.runtime?.harnessIsolationFlag ?? null;
        // A host claiming harness isolation with no declared flag gives the
        // scheduler nothing to pass — degrade to sequential rather than
        // dispatch unisolated executors believing they are isolated.
        if (typeof declaredFlag === 'string' && declaredFlag.length > 0) {
          harnessFlag = declaredFlag;
        } else {
          isolation = 'none';
        }
      }

      if (isolation === 'orchestrator-worktree') {
        const cwdTarget = parsed['cwd-target'];
        if (cwdTarget) {
          const promptArg = parsed.prompt ?? undefined;
          // #3714: resolve an EXPLICIT, non-sentinel per-agent model pin for the
          // spawned worktree executor. Passing `null` as the runtime resolver
          // (3rd arg) is LOAD-BEARING, not an oversight — it is what keeps
          // profile/tier-derived models out of argv. Codex's `modelMode: passive`
          // posture (ADR-1239) and ADR-2313 forbid GSD driving model selection on
          // this host; only an operator's EXPLICIT override may cross this seam.
          // resolveAgentModelOverride(..., null) returns a value ONLY when the
          // operator pinned one explicitly (measured: unpinned -> null,
          // "inherit" -> "inherit" meaning "use the ambient session model, don't
          // pass a flag", "" -> null, profile-only -> null). Do NOT swap in
          // resolve-model / a full model-resolver here: that resolver falls back
          // to a default (e.g. "sonnet") for the unpinned/profile-only cases,
          // and emitting that on Codex's exec argv is exactly the documented
          // #2310/#2311 regression (a model unknown to Codex forced into a
          // passive-posture host).
          //
          // Presence of a pin is necessary but not sufficient: resolveDispatchModelPin
          // applies the same VALUE policy the install-side .toml surface already
          // applies to this config key (trim / drop-inherit / drop-Anthropic-flavored
          // with a warning / drop-non-model-id-charset with a warning) so a global
          // Anthropic-flavored default or an injected config value never reaches argv.
          //
          // This whole VALUE policy — including its warning — is gated on the
          // resolved runtime's descriptor actually declaring a non-empty
          // `modelFlag`. The policy runs at this host-NEUTRAL site, so a host
          // with no modelFlag at all (kimi, kimi-code, opencode) was never
          // going to emit a --model regardless of the pin's value; running the
          // policy anyway produced a stderr warning claiming "dropping it so
          // the spawned executor falls back to the session model" on every
          // dispatch for such a host — misleading today, and actively wrong if
          // a Claude-capable host ever declares a modelFlag. When the
          // descriptor declares no modelFlag, skip the policy entirely: no
          // model, no warning, argv byte-identical to before this pin policy
          // existed.
          const declaresModelFlag = typeof runtimeEntry?.runtime?.orchestratorExec?.modelFlag === 'string' &&
            runtimeEntry.runtime.orchestratorExec.modelFlag.length > 0;
          let model;
          if (declaresModelFlag) {
            const { readGsdEffectiveModelOverrides, resolveAgentModelOverride } =
              require('./lib/install-model-override-resolver.cjs');
            // #4669: the 4th arg names the host being dispatched to, so a runtime-keyed
            // `model_overrides["gsd-executor"]` entry selects THIS host's pin. It does not
            // loosen the explicit-pin-only rule above: the runtime resolver stays `null`.
            const pinned = resolveAgentModelOverride(
              'gsd-executor', readGsdEffectiveModelOverrides(cwd), null, runtimeId);
            model = resolveDispatchModelPin('gsd-executor', pinned);
          }
          const resolution = resolveRuntimeOrchestratorExec(runtimeId, runtimeEntry, cwdTarget, promptArg, model, parsed['prompt-file']);
          // A host declaring orchestrator-worktree whose exec descriptor does not
          // resolve halts THIS wave's dispatch: isolation is forced to 'none' here,
          // and the EXEC_OK fail-closed halt of executor-isolation-dispatch.md treats a null exec as FATAL
          // (exit 1) after the worktree has already been created — it does not
          // degrade to sequential execution. resolveDispatchModelPin rejects any
          // leading-dash value (flag/option shape) before it ever reaches this
          // resolver specifically so it cannot trip the resolver's own
          // `unsafe_leading_dash_model` guard and turn a bad config value into
          // this fatal path; every other unresolvable model value likewise
          // degrades to "no --model" (session model fallback) rather than to
          // resolution.ok === false.
          if (resolution.ok) {
            exec = execOf(resolution);
          } else {
            isolation = 'none';
          }
        }
      }
    } catch {
      isolation = 'none';
      exec = null;
      harnessFlag = null;
    }
    return { runtimeId, isolation, exec, harnessFlag };
  }

  /** Resolve one runtime descriptor's `orchestratorExec` against a worktree, prompt and model (shared by the host and the #6303 foreign path). */
  function resolveRuntimeOrchestratorExec(runtimeId, runtimeEntry, cwdTarget, promptArg, model, promptFile) {
    const hostIntegration = require('./lib/host-integration.cjs');
    let orchestratorExec = runtimeEntry?.runtime?.orchestratorExec;
    // eslint-disable-next-line local/named-args-spec-from-registry -- compares a runtime descriptor's cwd flag for the host process argv gsd-tools builds, not a gsd-tools CLI flag
    if (orchestratorExec && orchestratorExec.cwdFlag === '--dir' && runtimeId === 'opencode') {
      // OpenCode 2.x `run` has no --dir: bind the worktree through the process cwd (ADR-5331 D5).
      const ocv = require('./lib/opencode-version.cjs');
      orchestratorExec = ocv.adaptOrchestratorExecForGeneration(orchestratorExec, ocv.detectOpencodeGeneration().generation);
    }
    const resolution = hostIntegration.resolveOrchestratorExec(orchestratorExec, cwdTarget, promptArg, model, promptFile);
    if (resolution.reason === 'prompt_exceeds_argv_limit') {
      process.stderr.write(`dispatch-isolation: ${resolution.reason}: the executor prompt is ${Buffer.byteLength(promptArg)} bytes and ${runtimeId} takes it only as one argument, which Linux caps at 131071 bytes.\n`);
    }
    return resolution;
  }

  /** The `exec` object of an ok resolution; `stdinFile` only where the host reads the prompt from stdin. */
  function execOf({ command, args, cwd, stdinFile }) {
    return stdinFile ? { command, args, cwd, stdinFile } : { command, args, cwd };
  }

  /**
   * #7147: read `--prompt-file` into `parsed.prompt` and make its path absolute, or exit with a usage
   * error. #7973: the file must be in the project folder (`cwd`, where a relative path starts) or in
   * the root of the git worktree that the command runs in; `--cwd` and `--project-dir` set where the
   * command runs. Links are followed.
   */
  function readPromptFileArg(parsed, cwd, worktreeRoot, verb) {
    const given = parsed['prompt-file'];
    if (given === null || given === undefined) return;
    const fail = (why) => error(`${verb}: ${why}`, ERROR_REASON.USAGE);
    if (parsed.prompt !== null && parsed.prompt !== undefined) fail('pass either --prompt or --prompt-file, not both');
    if (given === '') fail('--prompt-file needs a path');
    const file = require('path').resolve(cwd, given);
    const { tryWithinRoot, PathAcceptance } = require('./lib/security.cjs');
    const folders = [cwd, worktreeRoot];
    let contained = null;
    for (const folder of folders) {
      contained = tryWithinRoot(file, folder, PathAcceptance.AbsoluteInsideRoot);
      if (contained !== null) break;
    }
    if (contained === null) {
      let real = file;
      try { real = require('fs').realpathSync(file); } catch { /* no such file: show the path as given */ }
      const shown = real === file ? file : `${file} (it resolves to ${real})`;
      fail(`--prompt-file ${shown} is outside the permitted folders: it must be in ${[...new Set(folders)].join(' or ')}`);
    }
    let text;
    try {
      // A FIFO or a device would block the read.
      if (!require('fs').statSync(contained).isFile()) throw new Error('not a regular file');
      text = require('fs').readFileSync(contained, 'utf8');
    } catch (e) {
      fail(`cannot read --prompt-file ${file}: ${e.message}`);
    }
    if (text.length === 0) fail(`--prompt-file is empty: ${file}`);
    parsed.prompt = text;
    parsed['prompt-file'] = file;
  }

  /** True when `command` is a bare name that resolves to an executable file on PATH, through the shared binary-resolution seam. */
  function commandOnPath(command) {
    if (typeof command !== 'string' || command.length === 0 || command.includes('/') || command.includes('\\')) return false;
    return require('./lib/shell-command-projection.cjs').resolveExecutableBinary(command, { requireExecutable: true }) !== null;
  }

  /**
   * #6303 (ADR-3711 D1-D3, D7): resolve a plan's `executor_runtime` into a foreign dispatch, or the one
   * reason it degrades to the host's own dispatch. Returns `{ executorRuntime, fallback, isolation, exec }`;
   * `isolation`/`exec` are set only when the foreign dispatch is in effect. The branch is the TARGET
   * descriptor's declared `dispatch.isolation`, never a runtime id; the model is `execute.models.<target>`
   * only, so the host's pin cannot reach the spawned argv. Never throws.
   */
  function resolveCrossRuntimeDispatch({ ctx, parsed, hostRuntimeId }) {
    const cwd = ctx.projectRoot;
    const none = { executorRuntime: null, fallback: null, isolation: null, exec: null };
    try {
      if (!parsed.plan) return none;
      const declared = require('./lib/phase.cjs').resolvePlanExecutorRuntime(ctx, parsed.phase || null, parsed.plan);
      if (declared === null) return none;
      const target = declared.trim();
      // The value is plan text. Only a bare runtime id is ever echoed or looked up (verify plan-structure
      // holds the same grammar); anything else is an unknown runtime reported without its text.
      const isId = /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target);
      const degrade = (fallback) => ({ executorRuntime: isId ? target : null, fallback, isolation: null, exec: null });
      if (!isId) return degrade('unknown_runtime');
      const { readScopedConfigValue } = require('./lib/planning-workspace.cjs');
      const gate = readScopedConfigValue(ctx, ['workflow', 'cross_runtime_execution']);
      if (!gate.present || gate.value !== true) return degrade('gate_off');
      if (projectWorktreesOptedOut(ctx)) return degrade('worktrees_off');
      // A caller that forced this plan's isolation (the #2474 submodule gate, the #683 base-check
      // degrade) has decided it with context this resolver cannot see; the foreign dispatch never overrides it.
      if (dispatchIsolationOwner().isDispatchIsolation(parsed['force-isolation'])) return degrade('forced_isolation');
      const runtimes = require('./lib/capability-registry.cjs').runtimes;
      if (!runtimes || !Object.hasOwn(runtimes, target)) return degrade('unknown_runtime');
      if (target === hostRuntimeId) return degrade('same_runtime');
      const entry = runtimes[target];
      const declaredIsolation = entry?.runtime?.hostIntegration?.dispatch?.isolation;
      const descriptor = entry?.runtime?.orchestratorExec;
      if (declaredIsolation !== 'orchestrator-worktree' || !descriptor || typeof descriptor.command !== 'string') return degrade('descriptor_unresolved');
      // Probe PATH before anything that may spawn (the opencode generation probe runs `opencode --version`).
      if (!commandOnPath(descriptor.command)) return degrade('binary_absent');
      // Model: the target runtime's own key only, applied only when its descriptor declares a modelFlag.
      let model;
      if (typeof descriptor.modelFlag === 'string' && descriptor.modelFlag.length > 0) {
        const pin = readScopedConfigValue(ctx, ['execute', 'models', target]);
        model = resolveDispatchModelPin('gsd-executor', pin.present ? pin.value : null, { foreignTarget: true });
      }
      // Without a worktree yet (the per-plan decision is taken before it is created) the descriptor is
      // proven resolvable against the project directory and no exec is returned.
      const cwdTarget = parsed['cwd-target'] || cwd;
      const resolution = resolveRuntimeOrchestratorExec(target, entry, cwdTarget, parsed.prompt ?? undefined, model, parsed['prompt-file']);
      if (!resolution.ok) return degrade('descriptor_unresolved');
      return {
        executorRuntime: target,
        fallback: null,
        isolation: 'orchestrator-worktree',
        exec: parsed['cwd-target'] ? execOf(resolution) : null,
      };
    } catch {
      return none;
    }
  }

  function routeInspectDispatchIsolation({ args, cwd, raw, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('inspect-dispatch-isolation'), error);
    // The recording-only knobs (--force-isolation, --phase, --plan) are declared in the CLI surface
    // registry only so they reach this refusal, which says why they have no read-path meaning.
    const rejected = ['force-isolation', 'phase', 'plan'].filter((name) => parsed[name] !== null).map((name) => `--${name}`);
    if (rejected.length > 0) {
      error(
        `inspect-dispatch-isolation: ${rejected.join(', ')} ${rejected.length === 1 ? 'is a' : 'are'} recording-only argument${rejected.length === 1 ? '' : 's'} and cannot be used on the inspection verb — it resolves the runtime's DECLARED capability and records nothing. Use 'query dispatch-isolation' if you need the override applied and the decision recorded.`,
        ERROR_REASON.USAGE,
      );
    }
    // #2486: sentinel-free sibling of `dispatch-isolation` for INSPECTION
    // surfaces — /gsd:health's W025 check and /gsd:settings' Worktrees
    // branching. The dispatch verb above intentionally records its resolved
    // decision to the isolation sentinel as an unconditional side effect
    // (#3045 CORE REDESIGN): correct for executor dispatch, where the record
    // must be structurally unskippable — but wrong for a read-only
    // diagnostic. A health check that records a phase:null/plan:null
    // sentinel can hard-block every executor dispatch for the sentinel's
    // lifetime, across sessions sharing the main checkout. Inspection
    // surfaces call this verb instead. Two claims, both narrower than
    // "side-effect-free", and both exactly true (#2486 review, Majors 2 & 4):
    //
    //  1. SENTINEL-FREE, not write-free. This route writes nothing itself, and
    //     in particular never writes .gsd/dispatch-isolation-sentinel.json —
    //     the only write that can hard-block a later executor dispatch. It is
    //     NOT an unconditional claim of total filesystem purity: like every
    //     gsd-tools invocation, it runs the shared bootstrap and
    //     active-workstream resolution first. As of #3579's root-cause fix
    //     that bootstrap resolves via the non-mutating peekActiveWorkstream
    //     (never unlinks); an actual stale/invalid pointer is still
    //     self-healed, but only by whichever verb's own getActiveWorkstream
    //     call later consumes it for real — this inspection route makes no
    //     such call, so it is now also side-effect-free on the pointer file.
    //
    //  2. SHARED NEGOTIATION, for the arguments this verb accepts. Both verbs
    //     call resolveDispatchIsolationDecision, so the natural resolution
    //     cannot drift. It is NOT a claim of byte-identical output for every
    //     argv: routeDispatchIsolation applies --force-isolation AFTER the
    //     shared helper returns, so the same argv could otherwise yield
    //     'none' there and the declared capability here. Rather than let a
    //     caller receive a silently different answer, this verb REJECTS the
    //     recording-only knobs outright — they exist to be recorded, and a
    //     read has nothing to record.
    readPromptFileArg(parsed, cwd, ctx.worktreeRoot, 'inspect-dispatch-isolation');
    const { runtimeId, isolation, exec, harnessFlag } = resolveDispatchIsolationDecision({ parsed, cwd });
    if (parsed.json) {
      // #6303 / #4904: the same key set as `dispatch-isolation --json`, so a consumer written against
      // either verb reads the other verbatim. This read has no plan (--plan is refused above), so it
      // declares no executor runtime and never reports a fallback; it reads no record, so it never
      // holds one.
      output({ runtime: runtimeId, executorRuntime: null, isolation, exec, harnessFlag, fallback: null, held: false, decidedAt: null }, raw);
    } else {
      process.stdout.write(isolation);
    }
  }

  /**
   * #5682: ALSO record a plan-scoped decision at `.gsd/dispatch-isolation/<phase>--<plan>.json`, so a
   * second orchestrator's write to the single legacy slot cannot erase it. Same payload, same atomic
   * tmp+rename, same symlink/containment checks as the legacy directory. Best-effort: any failure is
   * swallowed so the legacy result is unchanged. The key rule lives in hooks/lib/isolation-sentinel.js
   * (the reader); if that module is unreachable from this install layout, only the legacy file is written.
   */
  function writeKeyedDispatchIsolationRecord(cwd, sentinelDir, payload, clock) {
    const nodePath = require('path');
    const nodeFs = require('fs');
    try {
      const {
        keyedSentinelPath, phaseSentinelPath, KEYED_SENTINEL_DIR, AGED_NONE_MAX_MS, hasJsonSuffix,
      } = require('../../hooks/lib/isolation-sentinel.js');
      // A plan-scoped decision lands at <phase>--<plan>.json; a plan-less one (the phase-level
      // degrade) at <phase>.json, so concurrent phase-level orchestrators keep separate records.
      const keyedFile = payload.plan
        ? keyedSentinelPath(cwd, payload.phase, payload.plan)
        : phaseSentinelPath(cwd, payload.phase);
      if (!keyedFile) return 'none';
      const keyedDir = nodePath.join(cwd, KEYED_SENTINEL_DIR);
      require('./lib/shell-command-projection.cjs').platformEnsureDir(keyedDir);
      if (nodeFs.lstatSync(keyedDir).isSymbolicLink() ||
          nodePath.relative(nodeFs.realpathSync(sentinelDir), nodeFs.realpathSync(keyedDir)) !== 'dispatch-isolation') {
        return 'failed';
      }
      const tmpPath = `${keyedFile}.tmp-${process.pid}-${require('crypto').randomBytes(6).toString('hex')}`;
      try {
        nodeFs.writeFileSync(tmpPath, JSON.stringify(payload), { flag: 'wx' });
        nodeFs.renameSync(tmpPath, keyedFile);
      } catch (writeError) {
        try { nodeFs.unlinkSync(tmpPath); } catch (_) { /* best-effort cleanup */ }
        throw writeError;
      }
      // Prune records and orphaned temp files older than the longest any record can still govern
      // (AGED_NONE_MAX_MS, #5479), measured on the injected clock.
      const cutoff = clock.now() - AGED_NONE_MAX_MS;
      const written = nodePath.basename(keyedFile);
      for (const name of nodeFs.readdirSync(keyedDir)) {
        if (name === written || !(hasJsonSuffix(name) || name.includes('.json.tmp-'))) continue;
        try {
          const file = nodePath.join(keyedDir, name);
          if (nodeFs.lstatSync(file).mtimeMs < cutoff) nodeFs.unlinkSync(file);
        } catch (_) { /* best-effort prune */ }
      }
      return 'written';
    } catch (_) {
      /* keyed record is best-effort; the legacy record already landed */
      return 'failed';
    }
  }

  /**
   * Atomically persist the resolved dispatch-isolation decision to the
   * run-scoped sentinel both isolation guard hooks read
   * (hooks/gsd-agent-isolation-guard.js, hooks/gsd-cursor-subagent-start.js;
   * shared reader hooks/lib/isolation-sentinel.js). Extracted so
   * `routeDispatchIsolation` (the #3045 CORE REDESIGN primary write path)
   * and `routeRecordDispatchIsolation` (the explicit verb, kept for the
   * per-plan degrade call site and back-compat/tests) share exactly one
   * write implementation. Never throws — returns `{ recorded, path, error? }`.
   */
  // The `.gsd/.gitignore` rules both dispatch-isolation writers seed (#5757 tool-owned directory), so the
  // executor-identity directory (#4904) is ignored whichever writer runs first.
  const DISPATCH_SENTINEL_IGNORE = Object.freeze({
    marker: '# gsd-core dispatch sentinel',
    rules: Object.freeze([
      '/dispatch-isolation-sentinel.json',
      '/dispatch-isolation-sentinel.json.tmp-*',
      '/dispatch-isolation/',
      '/dispatch-isolation-identity/',
      '/.gitignore',
    ]),
  });

  /**
   * #4904 (option (c), ADR-4630): write the executor identity a HELD plain query derived, for its own scope,
   * to `.gsd/dispatch-isolation-identity/<scope>.json` (`identityRecordName`). Only a held query calls this:
   * it writes no decision record, so without it the names the guards classify by would be as of the caller's
   * write. Never touches a decision record. Each scope (plan, phase, neither) has its own file, replaced whole
   * by an exclusive temp file and a rename, so a reader sees one complete snapshot; two queries at the same
   * scope race on the rename, and the file holds the snapshot renamed last. Records older than
   * AGED_NONE_MAX_MS are pruned, as in the keyed directory. Returns `{ recorded, dropped }`; never throws.
   */
  function writeExecutorIdentityRecord(cwd, { phase, plan, executorType, executorTypes }, { clock = require('./lib/clock.cjs').realClock } = {}) {
    const nodePath = require('path');
    const nodeFs = require('fs');
    let tmpPath = null;
    try {
      const sentinelLib = require('../../hooks/lib/isolation-sentinel.js');
      const executorTypeLib = require('./lib/executor-type.cjs');
      const name = sentinelLib.identityRecordName(phase, plan);
      if (!name) return { recorded: false, dropped: [] };
      const { record, dropped } = executorTypeLib.buildExecutorIdentityRecord({ phase, plan }, executorType, executorTypes, clock.now());
      const toolDir = require('./lib/gsd-tool-dir.cjs');
      toolDir.ensureToolOwnedGsdDir(cwd, DISPATCH_SENTINEL_IGNORE);
      const gsdDir = nodePath.join(cwd, '.gsd');
      const identityDir = nodePath.join(cwd, sentinelLib.IDENTITY_RECORD_DIR);
      require('./lib/shell-command-projection.cjs').platformEnsureDir(identityDir);
      // The tool-owned .gsd owner vetted `.gsd`; the record directory must be a real directory directly inside it.
      if (nodeFs.lstatSync(identityDir).isSymbolicLink() ||
          nodePath.relative(nodeFs.realpathSync(gsdDir), nodeFs.realpathSync(identityDir)) !== executorTypeLib.EXECUTOR_IDENTITY_DIR) {
        return { recorded: false, dropped };
      }
      const file = nodePath.join(identityDir, name);
      const candidateTmp = `${file}.tmp-${process.pid}-${require('crypto').randomBytes(6).toString('hex')}`;
      // Tracked from the exclusive create, so a failed write never leaves a partial temp file behind.
      const tmpFd = nodeFs.openSync(candidateTmp, 'wx');
      tmpPath = candidateTmp;
      try {
        nodeFs.writeFileSync(tmpFd, JSON.stringify(record));
      } finally {
        nodeFs.closeSync(tmpFd);
      }
      require('./lib/shell-command-projection.cjs').retryRenameSync(tmpPath, file);
      tmpPath = null;
      // The record has landed: the prune is best-effort and its own failure never voids the write. It reads
      // at most the reader's entry bound per write, so a crowded directory costs a write no more than it
      // costs a guard read; each later write prunes further.
      try {
        const cutoff = clock.now() - sentinelLib.AGED_NONE_MAX_MS;
        const handle = nodeFs.opendirSync(identityDir);
        try {
          let seen = 0;
          for (let ent = handle.readSync(); ent !== null && seen < sentinelLib.MAX_SCANNED_DIR_ENTRIES; ent = handle.readSync()) {
            seen += 1;
            const entry = ent.name;
            if (entry === name || !(sentinelLib.hasJsonSuffix(entry) || entry.includes('.json.tmp-'))) continue;
            try {
              const old = nodePath.join(identityDir, entry);
              if (nodeFs.lstatSync(old).mtimeMs < cutoff) nodeFs.unlinkSync(old);
            } catch (_) { /* best-effort prune */ }
          }
        } finally {
          handle.closeSync();
        }
      } catch (_) { /* best-effort prune: the record is written */ }
      return { recorded: true, dropped };
    } catch (_) {
      return { recorded: false, dropped: [] };
    } finally {
      if (tmpPath) {
        try { nodeFs.unlinkSync(tmpPath); } catch (_) { /* best-effort cleanup */ }
      }
    }
  }

  /**
   * #4904: remove the executor-identity record of one query scope, after a decision write recorded that
   * scope's decision (an unheld or forced `dispatch-isolation` query and `record-dispatch-isolation` alike):
   * the guards then read that decision for the scope, as on `next`. A regular file or a link is removed;
   * anything else, or any failure, is left for the reader's fail-closed rules and the 24-hour prune.
   * Never throws.
   */
  function removeExecutorIdentityRecord(cwd, phase, plan) {
    try {
      const nodePath = require('path');
      const nodeFs = require('fs');
      const sentinelLib = require('../../hooks/lib/isolation-sentinel.js');
      const name = sentinelLib.identityRecordName(phase, plan);
      if (!name) return;
      // Only inside the project: `.gsd` and the record directory must both be real directories, so a
      // linked directory can never steer the unlink to a file elsewhere.
      const gsdDir = nodePath.join(cwd, '.gsd');
      const identityDir = nodePath.join(cwd, sentinelLib.IDENTITY_RECORD_DIR);
      for (const dir of [gsdDir, identityDir]) {
        const st = nodeFs.lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) return;
      }
      const file = nodePath.join(identityDir, name);
      const st = nodeFs.lstatSync(file);
      if (st.isFile() || st.isSymbolicLink()) nodeFs.unlinkSync(file);
    } catch (_) { /* absent, or not ours to remove */ }
  }

  function writeDispatchIsolationSentinel(cwd, { isolation, harnessFlag = null, phase = null, plan = null, decidedBy = 'caller', decidedAt = null, executorType = null, executorTypes = null, producer = null, executorRuntime = null }, { clock = require('./lib/clock.cjs').realClock } = {}) {
    const nodePath = require('path');
    const nodeFs = require('fs');
    const sentinelDir = nodePath.join(cwd, '.gsd');
    const sentinelPath = nodePath.join(sentinelDir, 'dispatch-isolation-sentinel.json');
    // The clock seam, so a test can pin both timestamps (GSD_NOW_MS, #474).
    const writtenAt = clock.now();
    const payload = {
      isolation,
      harness_flag: harnessFlag || null,
      phase: phase || null,
      plan: plan || null,
      // #6213: a type the guards would refuse to read back is recorded as null (resolved just below).
      executor_type: null,
      // #4630 ADR Phase 2 — the record states WHO decided, so a re-query can
      // tell a decision it may re-derive from one it must honour. `resolver`:
      // derived here from state this resolver reads live on every call (the
      // #3737 opt-out, the #4222 base check), so a later query re-evaluates it
      // rather than holding it. `caller`: a `--force-isolation` decision from a
      // dispatch site that computed a degrade this resolver structurally
      // cannot reconstruct, so a later plain query must hold it. Defaulted to
      // `caller` on purpose: holding a degrade that could have been re-derived
      // costs one sequential run, while clobbering one the caller owns makes
      // the guard refuse the dispatch and the work does not run at all.
      decided_by: decidedBy,
      // #4904 — WHEN the decision was first made, so a renewed hold
      // lapses ten minutes after the degrade itself, not after the last gate
      // that re-recorded it. A fresh decision is decided as it is written; a
      // `--renew-held` re-record passes the held record's value through; the
      // reader clamps it to `written_at`, which covers every writer.
      decided_at: decidedAt ?? writtenAt,
      written_at: writtenAt,
      // #6303 (ADR-3711 D8): present only on a foreign dispatch's record, so every other record is unchanged.
      ...(producer ? { producer } : {}),
      ...(executorRuntime ? { executor_runtime: executorRuntime } : {}),
    };
    let droppedExecutorTypes = [];
    // A validator that fails to load records no executor type; it never prevents the rest of the
    // record from being written (this function's contract is: never throw).
    try {
      const executorTypeLib = require('./lib/executor-type.cjs');
      if (executorTypeLib.isValidExecutorType(executorType)) payload.executor_type = executorType;
      // #6213: a phase-level record (executorTypes an array) also names every routable hinted
      // executor of its phase as `executor_types` (sorted, de-duplicated, at most 64 valid names).
      // The reader refuses a record over SENTINEL_MAX_BYTES, so entries that would push the
      // serialized record past it are dropped from the end of the list rather than the record.
      if (Array.isArray(executorTypes)) {
        const sentinelLib = require('../../hooks/lib/isolation-sentinel.js');
        const maxBytes = sentinelLib.SENTINEL_MAX_BYTES;
        // The uncapped list: the entry cap is applied here so names capped out are reported too.
        const types = executorTypeLib.uniqueExecutorTypes(executorTypes);
        payload.executor_types = executorTypeLib.normalizeExecutorTypes(executorTypes);
        if (types.length > payload.executor_types.length) payload.executor_types_truncated = true;
        if (Buffer.byteLength(JSON.stringify(payload)) > maxBytes) {
          // Visible, not silent: the record says it was truncated and the caller reports the
          // dropped names. The reader treats a fresh applicable truncated record as unable to rule a
          // type out (isExecutorDispatch fails closed for a valid non-GSD-role name), and their
          // plan-scoped records still guard them.
          payload.executor_types_truncated = true;
          while (payload.executor_types.length > 0 && Buffer.byteLength(JSON.stringify(payload)) > maxBytes) {
            payload.executor_types = payload.executor_types.slice(0, -1);
          }
        }
        droppedExecutorTypes = types.slice(payload.executor_types.length);
      }
    } catch (_) { /* executor_type stays null */ }
    let tmpPath = null;
    try {
      // #5757: the shared tool-owned .gsd owner refuses a project-supplied
      // symlink (or ancestor redirect) and seeds/extends .gsd/.gitignore, so
      // this writer and the fork-probe cache apply one policy. An ordinary
      // ignore-file IO failure must not prevent recording isolation.
      const toolDir = require('./lib/gsd-tool-dir.cjs');
      try {
        toolDir.ensureToolOwnedGsdDir(cwd, DISPATCH_SENTINEL_IGNORE);
      } catch (ownerError) {
        // The recorded `error` text is observable JSON (hyrums-law): keep the
        // sentinel's historical wording, translating by the owner's stable code.
        if (ownerError && ownerError.code === toolDir.GSD_DIR_UNSAFE) {
          throw new Error('sentinel directory is a symlink or resolves outside the project');
        }
        if (ownerError && ownerError.code === toolDir.GSD_IGNORE_SYMLINK) {
          throw new Error('sentinel ignore file is a symlink');
        }
        throw ownerError;
      }
      // Atomic write: exclusive random temp file + rename, so a concurrent
      // reader (a guard hook firing mid-write) never observes a
      // partially-written sentinel, concurrent invocations sharing the same
      // sentinelDir never collide on the temp name, and a planted link at a
      // guessed temp name is never written through.
      // `tmpPath` is assigned only once the exclusive create succeeded, so an
      // EEXIST never unlinks an entry this process did not create.
      const candidateTmp = `${sentinelPath}.tmp-${process.pid}-${require('crypto').randomBytes(6).toString('hex')}`;
      const tmpFd = nodeFs.openSync(candidateTmp, 'wx');
      tmpPath = candidateTmp;
      try {
        nodeFs.writeFileSync(tmpFd, JSON.stringify(payload));
      } finally {
        nodeFs.closeSync(tmpFd);
      }
      require('./lib/shell-command-projection.cjs').retryRenameSync(tmpPath, sentinelPath);
      tmpPath = null;
      const keyed = writeKeyedDispatchIsolationRecord(cwd, sentinelDir, payload, clock);
      // #4904: this scope's decision is now what the guards read for it, so its identity record is
      // superseded, as on `next` where the decision write replaces the record that carried the names.
      // Only once the scope's own keyed record landed (or it has none): a failed keyed write leaves the
      // identity record in place rather than leave the scope with neither.
      if (keyed !== 'failed') removeExecutorIdentityRecord(cwd, payload.phase, payload.plan);
      return {
        recorded: true,
        path: '.gsd/dispatch-isolation-sentinel.json',
        ...(droppedExecutorTypes.length > 0 ? { droppedExecutorTypes } : {}),
        // #7876: present only after a failed keyed write, so a healthy answer is unchanged.
        ...(keyed === 'failed' ? { keyedFailed: true } : {}),
      };
    } catch (err) {
      return { recorded: false, path: '.gsd/dispatch-isolation-sentinel.json', error: err && err.message };
    } finally {
      if (tmpPath) {
        try { nodeFs.unlinkSync(tmpPath); } catch (_) { /* best-effort cleanup */ }
      }
    }
  }

  /**
   * #4561 — the degrade record a PLAIN `dispatch-isolation` query must not
   * overwrite, or `null`. Reads what `writeDispatchIsolationSentinel` writes
   * under `<cwd>/.gsd/` through the guards' shared reader, at the query's own
   * scope (`ownScope`; #5682 keyed records), so a parallel orchestrator's write
   * can neither hide the record nor outrank it. Returns it only when it is
   * present, fresh, well-formed, inside its hold window (`holdExpired`, from
   * `decided_at`, which `--renew-held` does not move), `none`, decided by the
   * caller, and every identifier the query names equals the record's. Never
   * throws: where hooks/lib/ is not installed
   * (`hostBehaviors.skipSharedHooksInstall`) it returns `null`, the pre-#4561
   * behaviour on installs that have no guard hook.
   */
  function heldDegradeRecord(cwd, { phase, plan }) {
    const held = readDegradeRecord(cwd, { phase, plan });
    if (!held || !held.present || held.stale || held.holdExpired || held.malformed) return null;
    if (held.isolation !== 'none') return null;
    // #4630 ADR Phase 2. Pre-fix this held ANY fresh in-scope `none`, which
    // made #4222 and #4561 mutually exclusive: the degrade #4222 re-derives is
    // itself written as a fresh in-scope `none`, so the next plain query held
    // the resolver's OWN prior answer and #4222's "reads live git state" was
    // silently untrue. Only a decision this resolver cannot re-derive is held.
    if (held.decidedBy !== 'caller') return null;
    if (phase !== null && phase !== held.phase) return null;
    if (plan !== null && plan !== held.plan) return null;
    return held;
  }

  // The shared reader at the resolver's own path and clock, for the query's
  // own scope, or null when the reader cannot be loaded or throws (see
  // heldDegradeRecord).
  function readDegradeRecord(cwd, dispatchIds) {
    let readSentinelAt;
    let realClock;
    try {
      ({ readSentinelAt } = require('../../hooks/lib/isolation-sentinel.js'));
      ({ realClock } = require('./lib/clock.cjs'));
    } catch {
      return null;
    }
    try {
      return readSentinelAt(cwd, { clock: realClock, dispatchIds, ownScope: true });
    } catch {
      return null;
    }
  }

  function routeRecordDispatchIsolation({ args, cwd, raw, error }) {
    // #3045: `routeDispatchIsolation` (the `dispatch-isolation` query) is now
    // the PRIMARY write path for the sentinel (CORE REDESIGN) — it records
    // as an unconditional side effect of resolving ISOLATION, which the
    // workflow must call to learn the value at all. This verb remains as an
    // explicit fallback for callers that resolve isolation through some
    // other means (or need to force a specific value, e.g. a caller with no
    // access to `--force-isolation` context) and for direct test coverage of
    // the write primitive. Both verbs share exactly one write implementation
    // (`writeDispatchIsolationSentinel`) so there is only one atomic-write
    // code path to reason about.
    //
    // Best-effort: a write failure here must never fail the workflow — the
    // guard hooks' own sentinel-absent path degrades to a conservative
    // registry+config check, so a missing sentinel is safe, just less precise.
    //
    // Output: { recorded: true|false, path, error? }
    const parsed = parseNamedArgsOrExit(args, specFor('record-dispatch-isolation'), error);
    // #4561: the same owner guard `routeDispatchIsolation` validates with — the
    // two verbs can no longer disagree on what a mode is.
    const isolation = parsed.isolation;
    if (!dispatchIsolationOwner().isDispatchIsolation(isolation)) {
      // The mode list is read from the owner, so the usage text cannot name a
      // vocabulary the validation one line up does not accept.
      error(
        `Usage: record-dispatch-isolation --isolation <${dispatchIsolationOwner().DISPATCH_ISOLATION_MODES.join('|')}> ` +
        '[--harness-flag <flag>|--harness-flag=<flag>] [--phase <n>] [--plan <id>] [--executor-type <agent>]',
        ERROR_REASON.USAGE,
      );
      return;
    }
    // #3045 MAJOR: the space-separated form rejects any value starting with
    // `--` (to avoid swallowing a missing value followed by another flag),
    // but that is exactly the shape of Cursor's real `harnessIsolationFlag`
    // — it declares the bare CLI flag `--worktree`
    // (gsd-core/bin/lib/capability-registry.cjs), which could therefore
    // never be persisted. (Windsurf declares NO `harnessIsolationFlag` at
    // all — its `hostIntegration.dispatch.isolation` is `none`; per
    // ADR-1239 it "genuinely cannot benefit" from worktree isolation
    // because it lacks named/concurrent subagent dispatch, so this is not a
    // gap to close for Windsurf.) The `--harness-flag=<value>` equals form
    // (mirrors the `--cwd=<path>` convention already used by this
    // dispatcher's top-level arg parsing above) carries the value
    // unambiguously and is never subject to that guard — any future runtime
    // whose registered flag happens to be bare-CLI-shaped benefits the same
    // way Cursor's does.
    const harnessFlag = parsed['harness-flag'] || null;
    const phase = parsed.phase || null;
    const plan = parsed.plan || null;

    // #6213: a GSD non-executor role is never recorded as the executor (it would hold that role to the
    // worktree rule); refuse it the way resolve-agent refuses it as a hint.
    let executorType = parsed['executor-type'] || null;
    if (isGsdNonExecutorRole(executorType)) {
      warnRefusedExecutorType(executorType);
      executorType = null;
    }
    // `record-dispatch-isolation` records a caller's own decision, the same
    // record `query dispatch-isolation --force-isolation` writes for the
    // dispatch sites. Stated rather than defaulted: this is the record #4561's
    // hold exists to protect (#4630 ADR Phase 2).
    const result = writeDispatchIsolationSentinel(cwd, { isolation, harnessFlag, phase, plan, executorType, decidedBy: 'caller' });
    output(result, raw);
  }

  function routeResolveDispatchType({ args, cwd, raw, error }) {
    const parsed = parseNamedArgsOrExit(args, specFor('resolve-dispatch-type'), error);
    const requested = parsed.requested ?? '';
    // #2508 Phase 4 Option A: resolve a requested GSD subagent name to the
           // type an Agent() call should use on the current runtime. On
           // named-dispatch runtimes (Claude, OpenCode, …) the name is returned
           // unchanged; on built-in-only runtimes (kimi-code) it maps to the
           // closest built-in (coder/explore/plan) by role-suffix heuristic.
           // The persona rides ${AGENT_SKILLS_*} (Phase 3 / #2510) regardless.
           //
           // Output:
           //   --raw (default) → prints the resolved type (e.g. "gsd-planner" or "plan")
           //   --json          → prints { runtime, requested, resolved, dispatch }
           try {
             const { resolveRuntime } = require('./lib/runtime-slash.cjs');
             const runtimeId = resolveRuntime(cwd);
             const registry = require('./lib/capability-registry.cjs');
             const runtimeEntry = registry.runtimes != null
               ? registry.runtimes[runtimeId]
               : null;
             const dispatch = runtimeEntry?.runtime?.hostIntegration?.dispatch ?? null;
             const hostIntegration = require('./lib/host-integration.cjs');
             const resolved = hostIntegration.resolveDispatchType(requested, dispatch);
             if (parsed.json) {
               output({ runtime: runtimeId, requested, resolved, dispatch }, raw);
             } else {
               process.stdout.write(String(resolved));
             }
           } catch {
             // Fail-closed: on any error, echo the requested name unchanged
             // (named-dispatch is the GSD default; degrading to it preserves
             // behavior for every runtime already in the field).
             process.stdout.write(String(requested));
           }
  }

  function routeResolveAgent({ args, cwd, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('resolve-agent'), error);
    // #1689: resolve a per-plan agent_hint specialist name to the subagent_type
           // an Agent() call should use. Returns the name unchanged when a
           // matching agent file exists in the active runtime's agent dir(s);
           // 'gsd-executor' when the name is absent, blank, or does not resolve.
           // Fail-closed is the fallback (gsd-executor) — never echo an
           // unvalidated name, which would make Agent() error and block the wave.
           //
           // Output:
           //   --plan <id> [--phase <p>] (no --name): the plan's own agent_hint resolved as the
           //   dispatch-isolation record resolves it (#6213); --json adds phase and plan, `requested`
           //   is the hint (null when none), `fallback` is true when the hint was not found or not used
           //   --raw (default) -> prints the resolved type (the hint, or 'gsd-executor')
           //   --json          -> prints { runtime, requested, resolved, fallback }
    const FALLBACK = 'gsd-executor';
    try {
      const { resolveRuntime } = require('./lib/runtime-slash.cjs');
      const runtimeId = resolveRuntime(cwd);
      // #6213: `--plan` (no `--name`) resolves the plan's OWN agent_hint on disk through
      // deriveRecordedExecutor, the resolution the dispatch-isolation record uses (routing toggle
      // included), so the dispatched type and the recorded type come from one read.
      if (!parsed.name && parsed.plan) {
        const { resolved, refused, hit, hint } = deriveRecordedExecutor(ctx, parsed.phase || null, parsed.plan);
        if (refused) warnRefusedHint(hint, FALLBACK);
        if (parsed.json) {
          // `requested` is the plan's agent_hint (null when none); `fallback` is `!hit`, as in --name mode.
          output({ runtime: runtimeId, phase: parsed.phase || null, plan: parsed.plan, requested: hint || null, resolved, fallback: !hit, ...(refused ? { refused: 'non-executor-role' } : {}) }, raw);
        } else {
          process.stdout.write(String(resolved));
        }
        return;
      }
      const requested = parsed.name ?? '';
      const { resolved, refused, hit } = resolveRoutedExecutor(requested, runtimeId, cwd);
      if (refused) warnRefusedHint(requested, FALLBACK);
      // `fallback` = we did NOT honor a resolvable hint (absent/flag-shaped name,
      // the named agent did not resolve, or resolution errored). Requesting
      // gsd-executor explicitly and resolving to it is NOT a fallback.
      const fellBack = !hit;
      if (parsed.json) {
        output({ runtime: runtimeId, requested: requested || null, resolved, fallback: fellBack, ...(refused ? { refused: 'non-executor-role' } : {}) }, raw);
      } else {
        process.stdout.write(String(resolved));
      }
    } catch {
      // Fail-closed: degrade to the legacy executor on any error so dispatch
      // never blocks on resolution.
      process.stdout.write(FALLBACK);
    }
  }

  /** #6213: the stderr warning for a hint that names a GSD non-executor role (resolve-agent). */
  function warnRefusedHint(hint, fallback) {
    process.stderr.write(`warning: agent_hint "${String(hint).trim()}" names a GSD non-executor role; dispatching ${fallback} instead (#6213)\n`);
  }

  /** #6213: the stderr warning for record-dispatch-isolation --executor-type naming a GSD non-executor role (nothing is dispatched; no executor is recorded). */
  function warnRefusedExecutorType(name) {
    process.stderr.write(`warning: --executor-type "${String(name).trim()}" names a GSD non-executor role; recording no executor (#6213)\n`);
  }

  // #6213: a GSD role other than gsd-executor (the MODEL_PROFILES keys), trimmed and case-folded. The one
  // predicate behind both the resolve-agent hint refusal and the record-dispatch-isolation refusal.
  function isGsdNonExecutorRole(name) {
    if (typeof name !== 'string') return false;
    const { MODEL_PROFILES: gsdRoles } = require('./lib/model-profiles.cjs');
    const folded = name.trim().toLowerCase();
    return folded !== 'gsd-executor' && Object.keys(gsdRoles).some((k) => k.toLowerCase() === folded);
  }

  /**
   * #6213: the ONE resolution of a plan's `agent_hint` to the executor an Agent() call dispatches,
   * shared by `resolve-agent` and the `dispatch-isolation` recorder so the executor the workflow
   * dispatches and the executor the isolation record names cannot diverge.
   *
   * The name is trimmed and case-folded before it is compared with GSD's own roles: a hint naming
   * a GSD non-executor role (gsd-verifier, gsd-planner, ...) is refused whatever its spacing or
   * case and resolves to gsd-executor. `hit` is true only when an installed hinted agent (or
   * gsd-executor itself) resolved. Never throws past its callers' try/catch.
   */
  function resolveRoutedExecutor(hint, runtimeId, cwd) {
    const FALLBACK = 'gsd-executor';
    const trimmed = typeof hint === 'string' ? hint.trim() : '';
    if (!trimmed || trimmed.startsWith('-')) return { resolved: FALLBACK, refused: false, hit: false };
    const folded = trimmed.toLowerCase();
    if (isGsdNonExecutorRole(trimmed)) return { resolved: FALLBACK, refused: true, hit: false };
    // A name the record could not carry (and the guards would refuse to read back) is never
    // routed to, so the printed executor and the recorded executor always satisfy one grammar.
    if (!require('./lib/executor-type.cjs').isValidExecutorType(trimmed)) return { resolved: FALLBACK, refused: false, hit: false };
    const { resolveAgentHint } = require('./lib/agent-install-check.cjs');
    // gsd-executor in any casing resolves as the canonical name, never as the caller's spelling.
    const lookup = folded === FALLBACK ? FALLBACK : trimmed;
    const found = resolveAgentHint(lookup, runtimeId, cwd);
    if (found === null) return { resolved: FALLBACK, refused: false, hit: false };
    return { resolved: found, refused: false, hit: true };
  }

  /** `workflow.agent_hint_routing` is off when it is boolean `false` or the string "false" (trimmed, any case). */
  function agentHintRoutingOff(ctx) {
    const { readScopedConfigValue } = require('./lib/planning-workspace.cjs');
    const routing = readScopedConfigValue(ctx, ['workflow', 'agent_hint_routing']);
    if (!routing.present) return false;
    if (routing.value === false) return true;
    return typeof routing.value === 'string' && routing.value.trim().toLowerCase() === 'false';
  }

  /**
   * #6213: the executor type a plan-scoped `dispatch-isolation` record names, derived from the
   * plan's OWN `agent_hint` (the parser `phase-plan-index` uses) under the SAME resolution
   * `resolve-agent` applies, so the recorder never depends on a shell value carried across tool
   * calls. With a phase, the plan is looked up in that phase; with no phase (`--plan` only) the plan
   * id is looked up across every phase directory and used only when exactly one plan carries it
   * (zero or several resolve to gsd-executor). `workflow.agent_hint_routing` off, a missing plan,
   * an absent hint, or any lookup failure gives 'gsd-executor'. A record with no plan gives
   * 'gsd-executor' (the phase-level list is deriveRecordedExecutorTypes). Returns the full
   * `{ resolved, refused, hit, hint }` so resolve-agent can report a refusal; never throws.
   */
  function deriveRecordedExecutor(ctx, phaseArg, planArg) {
    const cwd = ctx.projectRoot;
    const FALLBACK = 'gsd-executor';
    const none = { resolved: FALLBACK, refused: false, hit: false, hint: null };
    try {
      if (!planArg) return none;
      if (agentHintRoutingOff(ctx)) return none;
      const phaseLib = require('./lib/phase.cjs');
      const hint = phaseArg
        ? phaseLib.resolvePlanAgentHint(ctx, phaseArg, planArg)
        : phaseLib.resolvePlanAgentHintAcrossPhases(ctx, planArg).hint;
      if (hint === null) return none;
      const { resolveRuntime } = require('./lib/runtime-slash.cjs');
      return { ...resolveRoutedExecutor(hint, resolveRuntime(cwd), cwd), hint };
    } catch {
      return none;
    }
  }

  /**
   * #6213: the `executor_types` a PHASE-LEVEL record (phase set, no plan) names: the sorted,
   * de-duplicated routed executors, other than gsd-executor, of every canonical plan in that phase
   * (same resolution as deriveRecordedExecutor), each a valid executor type, NOT capped here (the
   * record writer caps at MAX_EXECUTOR_TYPES and reports what it drops). A plan-scoped record, routing off, or any failure gives []. A record with no phase and no
   * plan names the executors of every milestone phase directory. Never throws.
   */
  function deriveRecordedExecutorTypes(ctx, phaseArg, planArg) {
    const cwd = ctx.projectRoot;
    try {
      if (planArg) return [];
      if (agentHintRoutingOff(ctx)) return [];
      const { resolveRuntime } = require('./lib/runtime-slash.cjs');
      const runtimeId = resolveRuntime(cwd);
      const phaseLib = require('./lib/phase.cjs');
      const routed = (phaseArg ? phaseLib.listPhaseAgentHints(ctx, phaseArg) : phaseLib.listAllPhaseAgentHints(ctx))
        .map((hint) => resolveRoutedExecutor(hint, runtimeId, cwd).resolved)
        .filter((type) => type !== 'gsd-executor');
      // Uncapped: writeDispatchIsolationSentinel applies the cap and reports the names it drops.
      return require('./lib/executor-type.cjs').uniqueExecutorTypes(routed);
    } catch {
      return [];
    }
  }

  function routeAgentSkills({ args, raw, error, ctx }) {
    // --json emits typed IR { agent_type, block, skills_count } for test assertions
          // (#455). Default (no flag) outputs raw XML so workflow shell expansions work.
          // #5122: `--skills-only` is the agent's own self-load, asking for configured
          // skills only, never the persona fallback served to orchestrator-side injection.
          // The agent type is the first free word, whichever side of the flags it sits on.
          const agentSkillsSpec = specFor('agent-skills');
          const agentSkillsFlags = parseNamedArgsOrExit(args, agentSkillsSpec, error);
          init.cmdAgentSkills(ctx, positionalWords(args, agentSkillsSpec)[0], raw, agentSkillsFlags.json, agentSkillsFlags['skills-only']);
  }

  function routeSkillManifest({ args, raw, error, ctx }) {
    init.cmdSkillManifest(ctx, args, raw);
  }

  function routeHistoryDigest({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('history-digest'), error);
    commands.cmdHistoryDigest(ctx, raw);
  }

  function routePhases({ args, raw, error, ctx }) {
    routePhasesCommand({
            phase,
            milestone,
            args,
            raw,
            error,
            ctx,
          });
  }

  function routeAssumptionDelta({ args, cwd, raw, error, ctx }) {
    // #1561 — advisory architecture checkpoint. `scan <phase>` reads the
          // phase section via the same resolver as roadmap.get-phase and runs the
          // deterministic detectAssumptionDelta, emitting the typed IR as JSON.
          const sub = args[1];
          if (sub === 'scan') {
            const parsed = parseNamedArgsOrExit(args, specFor('assumption-delta.scan'), error);
            const phaseNum = args[2];
            // Reject missing or flag-shaped phase values (QA matrix: values that
            // look like flags). `scan --json` must not treat "--json" as a phase.
            if (!phaseNum || phaseNum.startsWith('-')) {
              error('Usage: assumption-delta scan <phase> [--terms <csv>]', ERROR_REASON.SDK_UNKNOWN_COMMAND);
              return;
            }
            // Optional --terms <csv> override (replaces the pluralization cues;
            // optional/chosen keep defaults). An EMPTY value ("") or a flag-shaped
            // value restores the curated defaults (does NOT disable pluralization).
            // Terms are normalized (deduped, alphanumeric-only, capped) by
            // detectAssumptionDelta's resolveTerms.
            let termsOverride;
            const termsVal = parsed.terms;
            if (typeof termsVal === 'string' && !termsVal.startsWith('-')) {
              const list = termsVal
                .split(',')
                .map((t) => t.trim().toLowerCase())
                .filter((t) => t.length > 0);
              termsOverride = list.length > 0 ? { pluralization: list } : undefined;
            }
            // An unresolvable phase section is not a negative verdict. Feeding
            // `''` to the detector reported "examined, found nothing" for a
            // probe that never had input — no ROADMAP.md, or a phase number
            // absent from it, both read as a confident `detected:false`
            // (ADR-3889 failure class (c), #3909). Exit stays 0: this is an
            // ADR-2980 degraded result carried in the payload, and ADR-3889 P8
            // pins the gsd-tools exit projection at v1.
            const section = roadmap.getRoadmapPhaseWithFallback(ctx, phaseNum);
            if (typeof section !== 'string' || section.trim() === '') {
              output({ skipped: true, reason: 'phase_unresolved' }, raw);
              return;
            }
            const result = detectAssumptionDelta(section, termsOverride);
            output(result, raw);
            return;
          }
          error(`Unknown assumption-delta subcommand: ${printableArg(String(sub))}. Available: scan`, ERROR_REASON.SDK_UNKNOWN_COMMAND);
  }

  function routeRequirements({ args, raw, error, ctx }) {
    const subcommand = args[1];
    // #6090: a flag is refused before any id is written.
    if (Object.hasOwn(CLI_SURFACE, `requirements.${subcommand}`)) {
      parseNamedArgsOrExit(args, specFor(`requirements.${subcommand}`), error);
    }
          if (subcommand === 'mark-complete') {
            milestone.cmdRequirementsMarkComplete(ctx, args.slice(2), raw);
          } else if (subcommand === 'ready-ids') {
            // #2388: read-only shared-ID gate — computes which of the given
            // requirement IDs are safe to hand to mark-complete right now
            // (no sibling *-PLAN.md in the same phase dir still missing its
            // *-SUMMARY.md for that ID).
            milestone.cmdRequirementsReadyIds(ctx, args.slice(2), raw);
          } else if (subcommand === 'revert-phase') {
            // #2388: gaps_found-only revert — flips this phase's own
            // requirement IDs back out of Complete (checkbox + traceability
            // row) before the gap report renders.
            milestone.cmdRequirementsRevertPhase(ctx, args.slice(2), raw);
          } else {
            error('Unknown requirements subcommand. Available: mark-complete, ready-ids, revert-phase', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeGapAnalysis({ args, raw, error, ctx }) {
    // Post-planning gap checker (#2493) — unified REQUIREMENTS.md +
          // CONTEXT.md <decisions> coverage report against PLAN.md files.
          gapChecker.cmdGapAnalysis(ctx, args.slice(1), raw);
  }

  function routeMilestone({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          if (subcommand === 'complete') {
            const parsed = parseNamedArgsOrExit(args, specFor('milestone.complete'), error);
            const milestoneName = parsed.name;
            // #1871: archive phase dirs by default on milestone complete so the next
            // new-milestone never inherits un-archived dirs. --no-archive-phases opts out.
            const archivePhases = !parsed['no-archive-phases'];
            const force = parsed.force;
            // #2118: --dry-run prints a preview plan without mutating.
            const dryRun = parsed['dry-run'];
            // #2142: quick-task archival is opt-in (default OFF) — unlike
            // --no-archive-phases' inverted shape, absence of this flag means
            // "do nothing" rather than "skip a default-on behavior".
            const archiveQuick = parsed['archive-quick'];
            // #3726: explicit mutation opt-in — without --confirm (and without
            // --dry-run) the command refuses before touching anything. Distinct
            // from --force, which bypasses the narrow scope guards only.
            const confirm = parsed.confirm;
            // #5706 (epic #3628): optional caller-supplied release map file.
            // A flag with no usable value fails loud rather than being dropped: the spec reads a
            // bare --release-map (no value, or a flag-shaped one) as '' and an absent one as null.
            const releaseMap = parsed['release-map'];
            if (releaseMap !== null && releaseMap.trim() === '') {
              error('--release-map requires a file path (a JSON array of release-map entries)');
            }
            // The version is the first word wherever the flags stand, so `--dry-run v1.0` reads too.
            const version = positionalWords(args, specFor('milestone.complete'), 2)[0];
            milestone.cmdMilestoneComplete(ctx, version, { name: milestoneName, archivePhases, force, dryRun, archiveQuick, confirm, releaseMap }, raw);
          } else if (subcommand === 'archive-quick') {
            // #2142 escalation: narrow archival-only entry point (does NOT
            // touch ROADMAP/REQUIREMENTS/MILESTONES.md, runs no completion
            // guards) — safe to call against an already-completed milestone,
            // unlike `milestone complete --archive-quick`.
            const parsed = parseNamedArgsOrExit(args, specFor('milestone.archive-quick'), error);
            const version = positionalWords(args, specFor('milestone.archive-quick'), 2)[0];
            milestone.cmdQuickArchive(ctx, version, { dryRun: parsed['dry-run'] }, raw);
          } else if (subcommand === 'next-step') {
            // #6724: the one milestone-end routing rule (audit | gap-closure | close).
            parseNamedArgsOrExit(args, specFor('milestone.next-step'), error);
            milestoneNextStep.cmdMilestoneNextStep(ctx, positionalWords(args, specFor('milestone.next-step'), 2)[0], raw);
          } else if (subcommand === 'release-tags') {
            // #5705 (epic #3628 Phase 1): repository-scoped annotated release tags.
            milestoneReleaseTags.cmdMilestoneReleaseTags(ctx, args, raw);
          } else {
            error('Unknown milestone subcommand. Available: complete, archive-quick, next-step, release-tags', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeProgress({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('progress.bar'), error);
    const subcommand = args[1] || 'json';
          commands.cmdProgressRender(ctx, subcommand, raw);
  }

  function routeUat({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          if (subcommand === 'render-checkpoint') {
            const uat = require('./lib/uat.cjs');
            const options = parseNamedArgsOrExit(args, specFor('uat.render-checkpoint'), error);
            uat.cmdRenderCheckpoint(ctx, options, raw);
          } else if (subcommand === 'classify-coverage') {
            const coverage = require('./lib/coverage.cjs');
            const options = parseNamedArgsOrExit(args, specFor('uat.classify-coverage'), error);
            coverage.cmdClassify(ctx, options, raw);
          } else if (subcommand === 'complete-session') {
            const uat = require('./lib/uat.cjs');
            const uatPath = args[2];
            const options = parseNamedArgsOrExit(args, specFor('uat.complete-session'), error);
            return uat.cmdUatCompleteSession(ctx, uatPath, { message: options.message }, raw);
          } else {
            error('Unknown uat subcommand. Available: render-checkpoint, classify-coverage, complete-session', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  // #6693: the deterministic dependency-cycle check the ingest-docs synthesizer runs
  // over the classifier's `depends_on` graph. It reads the one directory of classification
  // JSON files the caller names with --dir, and matches root-relative `depends_on` entries
  // against the project root derived from --dir (nearest ancestor with .planning; ctx.projectRoot only as the
  // fallback), not the working directory. A relative --dir resolves against the --project-dir value when given, else --cwd, else the invoking directory.
  function routeIngestDocs({ args, cwd, raw, error, ctx, invokingCwd }) {
    const subcommand = args[1];
    if (subcommand === 'cycle-check') {
      const ingestDocs = require('./lib/ingest-docs.cjs');
      const options = parseNamedArgsOrExit(args, specFor('ingest-docs.cycle-check'), error);
      ingestDocs.cmdIngestDocsCycleCheck(options, raw, { projectRoot: ctx.projectRoot, cwd: invokingCwd || cwd });
    } else {
      error('Unknown ingest-docs subcommand. Available: cycle-check', ERROR_REASON.SDK_UNKNOWN_COMMAND);
    }
  }

  function routeStats({ args, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('stats.json'), error);
    const subcommand = args[1] || 'json';
          commands.cmdStats(ctx, subcommand, raw);
  }

  function routeTodo({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          if (subcommand === 'complete') {
            // #4096: this verb's flag surface is closed. `--dry-run` is parsed
            // and plumbed (mirroring routeMilestone / #2118), and any OTHER
            // flag fails loudly instead of being silently ignored — an
            // accepted-but-ignored safety flag converts a deliberate preview
            // into the mutation it was meant to avoid. The spec's rejectShortFlags
            // and unknownFlagMessage refuse long and short flags with that wording.
            const parsed = parseNamedArgsOrExit(args, specFor('todo.complete'), error);
            commands.cmdTodoComplete(ctx, args[2], { dryRun: parsed['dry-run'] }, raw);
          } else if (subcommand === 'match-phase') {
            parseNamedArgsOrExit(args, specFor('todo.match-phase'), error);
            commands.cmdTodoMatchPhase(ctx, args[2], raw);
          } else {
            error('Unknown todo subcommand. Available: complete, match-phase', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeScaffold({ args, cwd, raw, error, ctx }) {
    const scaffoldType = args[1];
          // `--name` is multi-word: the spec's `multiwordFlags` collects the words up to the
          // next flag, a token count the single-token-per-flag boundary walk cannot represent.
          const scaffoldParsed = parseNamedArgsOrExit(args, specFor('scaffold'), error);
          const scaffoldOptions = {
            phase: scaffoldParsed.phase,
            name: scaffoldParsed.name,
            gitkeep: scaffoldParsed.gitkeep,
          };
          commands.cmdScaffold(ctx, scaffoldType, scaffoldOptions, raw);
  }

  function routeLoop({ args, cwd, raw, error, ctx, workstreamContext }) {
    // loop render-hooks <point>
          const loopSubcommand = args[1];
          if (loopSubcommand === 'render-hooks') {
            // --config-dir, --active-cap <capId>, --runtime <r> (#2003: explicit runtime override so
            // the config-dir resolution bypasses the persisted-runtime fallback) and
            // --after-fingerprint <phaseDir> (#5105 R2: gate out verify:post steps whose declared
            // artifact already exists) each take a value in the space or `=` form; the seam refuses
            // a flag that is present without one, before any of it is used.
            const loopParsed = parseNamedArgsOrExit(args, specFor('loop.render-hooks'), error);
            // The spec trims the `=` form (`--runtime= claude` reads as `claude`); a space-form value is as typed.
            const loopValue = (name) => (loopParsed[name] === null ? undefined : loopParsed[name]);
            const loopConfigDir = loopValue('config-dir');
            loopResolver.cmdLoopRenderHooks(ctx, args[2], raw, {
              configDir: loopConfigDir ? path.resolve(loopConfigDir) : undefined,
              activeCap: loopValue('active-cap'),
              runtime: loopValue('runtime'),
              afterFingerprint: loopValue('after-fingerprint'),
              // #6533 (ADR-6178 D1, D3): the render's context and, with --context quick, the quick task.
              context: loopValue('context'),
              quick: loopValue('quick'),
              quickModes: loopValue('quick-modes'),
              run: quickRunInput(ctx, workstreamContext),
            });
          } else {
            error(
              `Unknown loop subcommand: ${printableArg(String(loopSubcommand))}. Available: render-hooks`,
              ERROR_REASON ? ERROR_REASON.SDK_UNKNOWN_COMMAND : undefined,
            );
          }
  }

  function routePhasePlanIndex({ args, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('phase-plan-index'), error);
    phase.cmdPhasePlanIndex(ctx, args[1], raw);
  }

  function routeStateSnapshot({ args, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('state-snapshot'), error);
    state.cmdStateSnapshot(ctx, raw);
  }

  function routeSummaryExtract({ args, cwd, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('summary-extract'), error);
    const summaryPath = args[1];
          const fields = parsed.fields !== null ? parsed.fields.split(',') : null;
          commands.cmdSummaryExtract(ctx, summaryPath, fields, raw);
  }

  async function routeWebsearch({ args, cwd, raw, error }) {
    const parsed = parseNamedArgsOrExit(args, specFor('websearch'), error);
    const query = args[1];
          await commands.cmdWebsearch(query, {
            limit: parsed.limit !== null ? parseInt(parsed.limit, 10) : 10,
            freshness: parsed.freshness,
          }, raw);
  }

  function routeWorkstream({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          const WORKSTREAM_SUBCOMMANDS = ['create', 'list', 'status', 'complete', 'set', 'get', 'progress'];
          const parsed = WORKSTREAM_SUBCOMMANDS.includes(subcommand)
            ? parseNamedArgsOrExit(args, specFor(`workstream.${subcommand}`), error)
            : null;
          if (subcommand === 'create') {
            workstream.cmdWorkstreamCreate(ctx, args[2], {
              migrate: !parsed['no-migrate'],
              migrateName: parsed['migrate-name'],
            }, raw);
          } else if (subcommand === 'list') {
            workstream.cmdWorkstreamList(ctx, raw);
          } else if (subcommand === 'status') {
            workstream.cmdWorkstreamStatus(ctx, args[2], raw);
          } else if (subcommand === 'complete') {
            workstream.cmdWorkstreamComplete(ctx, args[2], {}, raw);
          } else if (subcommand === 'set') {
            // #6090: `--clear` stands where the name does; after a name it would be ignored.
            // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: position check on a flag the seam has already read
            if (parsed.clear && args[2] !== '--clear') {
              error('--clear takes no name: workstream set <name> | workstream set --clear', ERROR_REASON.USAGE);
            }
            workstream.cmdWorkstreamSet(ctx, args[2], raw);
          } else if (subcommand === 'get') {
            workstream.cmdWorkstreamGet(ctx, raw);
          } else if (subcommand === 'progress') {
            workstream.cmdWorkstreamProgress(ctx, raw);
          } else {
            error('Unknown workstream subcommand. Available: create, list, status, complete, set, get, progress', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  /** A refused `worktree` call exits 2, as the family's own usage errors do. */
  function refuseWorktreeUsage(message) {
    require('./lib/io.cjs').writeUsageRefusal((s) => process.stderr.write(s), `${message}\n`);
    process.exitCode = 2;
  }

  function routeWorktree({ args, ctx, raw, error }) {
    const subcommand = args[1];
          const worktreeSafety = require('./lib/worktree-safety.cjs');
          if (subcommand === 'cleanup-wave') {
            worktreeSafety.cmdWorktreeCleanupWave(ctx, args.slice(2));
          } else if (subcommand === 'record-agent') {
            worktreeSafety.cmdWorktreeRecordAgent(ctx, args.slice(2));
          } else if (subcommand === 'reap-orphans') {
            const read = require('./lib/cli-surface.cjs').readHandlerFlags(args.slice(2), 'worktree.reap-orphans');
            if ('refusal' in read) return refuseWorktreeUsage(read.refusal);
            worktreeSafety.cmdWorktreeReapOrphans(ctx);
          } else if (subcommand === 'worker-record') {
            worktreeSafety.cmdWorktreeWorkerRecord(ctx, args.slice(2));
          } else if (subcommand === 'worker-status') {
            worktreeSafety.cmdWorktreeWorkerStatus(ctx, args.slice(2));
          } else if (subcommand === 'worker-complete') {
            worktreeSafety.cmdWorktreeWorkerComplete(ctx, args.slice(2));
          } else if (subcommand === 'base-check' || subcommand === 'set-baseref') {
            const baseRef = require('./lib/worktree-base-ref.cjs');
            const run = subcommand === 'base-check' ? baseRef.cmdWorktreeBaseCheck : baseRef.cmdWorktreeSetBaseRef;
            try {
              run(ctx, args.slice(2));
            } catch (err) {
              if (!(err instanceof baseRef.BaseRefUsageError)) throw err;
              refuseWorktreeUsage(err.message);
            }
          } else if (subcommand === 'create') {
            worktreeSafety.cmdWorktreeCreate(ctx, args.slice(2));
          } else {
            error('Unknown worktree subcommand. Available: cleanup-wave, record-agent, reap-orphans, base-check, set-baseref, create, worker-record, worker-status, worker-complete', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeDocsInit({ args, cwd, raw, error, ctx }) {
    parseNamedArgsOrExit(args, specFor('docs-init'), error);
    // Phase 6 (#3575): dispatch via SDK executeForCjs when available.
          // SDK handler: docsInit in sdk/src/query/docs-init.ts.
          const handled = _dispatchNonFamily({
            registryCommand: 'docs-init',
            registryArgs: args.slice(1),
            legacyCommand: 'docs-init',
            legacyArgs: args.slice(1),
            cwd,
            raw,
            error,
            output: output,
          });
          if (!handled) docs.cmdDocsInit(ctx, raw);
  }

  function routeLearnings({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          const LEARNINGS_SUBCOMMANDS = ['list', 'query', 'copy', 'prune', 'delete'];
          const parsed = LEARNINGS_SUBCOMMANDS.includes(subcommand)
            ? parseNamedArgsOrExit(args, specFor(`learnings.${subcommand}`), error)
            : null;
          if (subcommand === 'list') {
            learnings.cmdLearningsList(raw);
          } else if (subcommand === 'query') {
            learnings.cmdLearningsQuery(parsed.tag, raw);
          } else if (subcommand === 'copy') {
            learnings.cmdLearningsCopy(ctx, raw);
          } else if (subcommand === 'prune') {
            learnings.cmdLearningsPrune(parsed['older-than'], raw);
          } else if (subcommand === 'delete') {
            const id = args[2];
            if (!id) error('Usage: gsd-tools learnings delete <id>', ERROR_REASON.USAGE);
            learnings.cmdLearningsDelete(id, raw);
          } else {
            error('Unknown learnings subcommand. Available: list, query, copy, prune, delete', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeWindows({ args, cwd, raw, error, ctx }) {
    // windows status | append | waive | fixed  (issue #1950)
    // All subcommands emit JSON; `--raw` is accepted for forward-compat with
    // capture-stdout hooks but is a no-op (output shape is JSON in both modes).
    const subcommand = args[1];
    const rest = args.slice(2);
    try {
      if (subcommand === 'status') {
        parseNamedArgsOrExit(args, specFor('windows.status'), (message) => error(message, 'windows_usage'));
        brokenWindows.cmdWindowsStatus(ctx, { raw });
      } else if (subcommand === 'append') {
        brokenWindows.cmdWindowsAppend(ctx, rest, { raw });
      } else if (subcommand === 'waive') {
        brokenWindows.cmdWindowsWaive(ctx, rest, { raw });
      } else if (subcommand === 'fixed') {
        brokenWindows.cmdWindowsMarkFixed(ctx, rest, { raw });
      } else {
        error(
          `Unknown windows subcommand: ${printableArg(String(subcommand || '(none)'))}. Available: status, append, waive, fixed`,
          ERROR_REASON.SDK_UNKNOWN_COMMAND,
        );
      }
    } catch (e) {
      // ADR-3889: error() now throws ExitError instead of calling
      // process.exit(1) directly, so an ExitError raised by error() INSIDE
      // this try (e.g. the "Unknown windows subcommand" call above, or one
      // inside cmdWindowsStatus/Append/Waive/MarkFixed) lands HERE instead of
      // terminating uncatchably. It must be re-thrown unconditionally, before
      // the WindowsError name check below, or it falls through to the
      // generic branch and gets re-wrapped with a wrong message/reason,
      // discarding the original exit code.
      if (e instanceof ExitError) throw e;
      // WindowsError carries a REASON code; surface it through the structured
      // error path so tests can assert on the typed reason.
      if (e && e.name === 'WindowsError' && typeof e.reason === 'string') {
        error(e.message || 'broken-windows error', e.reason);
      }
      // Non-WindowsError: surface the message verbatim and exit non-zero.
      error(`broken-windows: ${(e && e.message) ? e.message : String(e)}`, ERROR_REASON.UNKNOWN);
    }
  }

  function routeTeamsStatus({ args, cwd, raw, error, ctx }) {
    const parsed = parseNamedArgsOrExit(args, specFor('teams-status'), error);
    const teamsStatus = require('./lib/teams-status.cjs');
          teamsStatus.cmdTeamsStatus(ctx, { active: parsed.active });
  }

  // #3023 follow-up (adversarial review finding): the shared hook bundle's
  // directory name is runtime-descriptor-driven (bin/install.js
  // `hostBehaviors.sharedHooksDirName`; default 'hooks', pi renames it to
  // 'gsd-hooks'). A hardcoded 'hooks' literal in GSD_PREFIX_MANAGED_DIRS left
  // this scan blind to a renamed bundle: `fs.existsSync(configDir/hooks)` is
  // false for a pi install, so the ENTIRE gsd-hooks/ tree — including any
  // user-added file inside it — was invisible to detect-custom-files and
  // therefore never backed up before the next clean-install wipe (silent
  // data loss).
  //
  // Resolution order, mirroring bin/install.js's own resolveSharedHooksDirName:
  //   1. Read the per-install runtime marker written by the installer at
  //      <configDir>/gsd-core/.gsd-runtime (#2297).
  //   2. Look up that runtime's `hostBehaviors.sharedHooksDirName` in the
  //      SHIPPED capability registry (./lib/capability-registry.cjs — a data
  //      module in the same installed tree as this file). Deliberately NOT
  //      `require('bin/install.js')`: that file is never shipped into an
  //      installed tree (the #3024/#2071 bug class), so only the shipped data
  //      module is read here.
  //
  // Asymmetric fallback: when the runtime or its descriptor cannot be
  // determined (an install predating the marker, an unreadable/corrupt
  // registry, or an unrecognized runtime id) this does NOT guess a single
  // name — it returns every known candidate name instead. Over-scanning is
  // safe here: a candidate directory that does not exist is silently skipped
  // by the caller's `fs.existsSync` guard, and a file already tracked in the
  // manifest is never reported as custom. Under-scanning is the actual bug
  // being fixed: it would make a user's file vanish on the next wipe without
  // ever being backed up.
  function resolveSharedHooksDirCandidates(configDir) {
    const DEFAULT_NAME = 'hooks';
    // A resolved name is joined onto configDir and read back — reject
    // anything that isn't a plain, separator-free segment so a corrupt
    // registry value can never walk the scan outside the config root.
    const isSafeSegment = (name) =>
      typeof name === 'string' &&
      name.trim() !== '' &&
      name.trim() === name &&
      name !== '.' &&
      name !== '..' &&
      !name.includes('/') &&
      !name.includes('\\');

    let registry = null;
    try {
      registry = require('./lib/capability-registry.cjs');
    } catch {
      registry = null;
    }

    const knownNames = new Set([DEFAULT_NAME]);
    if (registry && registry.runtimes && typeof registry.runtimes === 'object') {
      for (const desc of Object.values(registry.runtimes)) {
        const name = desc && desc.runtime && desc.runtime.hostBehaviors &&
          desc.runtime.hostBehaviors.sharedHooksDirName;
        if (isSafeSegment(name)) knownNames.add(name);
      }
    }

    let runtimeId = null;
    try {
      const markerPath = path.join(configDir, 'gsd-core', '.gsd-runtime');
      const raw = fs.readFileSync(markerPath, 'utf8').trim();
      runtimeId = raw || null;
    } catch {
      runtimeId = null;
    }

    if (runtimeId && registry && registry.runtimes && registry.runtimes[runtimeId]) {
      const desc = registry.runtimes[runtimeId];
      const name = desc && desc.runtime && desc.runtime.hostBehaviors &&
        desc.runtime.hostBehaviors.sharedHooksDirName;
      return [isSafeSegment(name) ? name : DEFAULT_NAME];
    }

    // Runtime undeterminable: scan every known candidate (see asymmetric
    // fallback comment above).
    return Array.from(knownNames);
  }

  async function routeDetectCustomFiles({ args, cwd, raw, error }) {
    // `--config-dir` is a required flag of the spec; the seam refuses a missing or empty one.
          const configDir = parseNamedArgsOrExit(args, specFor('detect-custom-files'), error)['config-dir'];
          const resolvedConfigDir = path.resolve(configDir);
          if (!fs.existsSync(resolvedConfigDir)) {
            error(`Config directory not found: ${resolvedConfigDir}`, ERROR_REASON.USAGE);
          }

          const manifestPath = path.join(resolvedConfigDir, 'gsd-file-manifest.json');
          if (!fs.existsSync(manifestPath)) {
            // No manifest — cannot determine what is custom. Return empty list
            // (same behaviour as saveLocalPatches in install.js when no manifest).
            const out = { custom_files: [], custom_count: 0, manifest_found: false };
            process.stdout.write(JSON.stringify(out, null, 2));
            return;
          }

          let manifest;
          try {
            manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
          } catch {
            const out = { custom_files: [], custom_count: 0, manifest_found: false, error: 'manifest parse error' };
            process.stdout.write(JSON.stringify(out, null, 2));
            return;
          }

          const manifestKeys = new Set(Object.keys(manifest.files || {}));

          // GSD-managed directories to scan for user-added files. Whole-owned
          // roots are wiped recursively; shared runtime roots are pruned by the
          // same gsd-* top-level prefix used by install.js _removeGsdEntries.
          const GSD_WHOLE_MANAGED_DIRS = [
            'gsd-core',
            path.join('commands', 'gsd'),
          ];
          const GSD_PREFIX_MANAGED_DIRS = [
            'agents',
            ...resolveSharedHooksDirCandidates(resolvedConfigDir),
            'skills',
          ];

          function collectCustomFiles(dir, baseDir, manifestKeys, out) {
            if (!fs.existsSync(dir)) return;
            const stat = fs.statSync(dir);
            if (stat.isFile()) {
              const relPath = path.relative(baseDir, dir).replace(/\\/g, '/');
              if (!manifestKeys.has(relPath)) {
                out.push(relPath);
              }
              return;
            }
            if (!stat.isDirectory()) return;
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const fullPath = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                collectCustomFiles(fullPath, baseDir, manifestKeys, out);
                continue;
              }
              // Use forward slashes for cross-platform manifest key compatibility
              const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
              if (!manifestKeys.has(relPath)) {
                out.push(relPath);
              }
            }
          }

          const customFiles = [];
          for (const managedDir of GSD_WHOLE_MANAGED_DIRS) {
            const absDir = path.join(resolvedConfigDir, managedDir);
            if (!fs.existsSync(absDir)) continue;
            collectCustomFiles(absDir, resolvedConfigDir, manifestKeys, customFiles);
          }
          for (const managedDir of GSD_PREFIX_MANAGED_DIRS) {
            const absDir = path.join(resolvedConfigDir, managedDir);
            if (!fs.existsSync(absDir)) continue;
            for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
              if (!entry.name.startsWith('gsd-')) continue;
              collectCustomFiles(path.join(absDir, entry.name), resolvedConfigDir, manifestKeys, customFiles);
            }
          }

          const out = {
            custom_files: customFiles,
            custom_count: customFiles.length,
            manifest_found: true,
            manifest_version: manifest.version || null,
          };
          process.stdout.write(JSON.stringify(out, null, 2));
  }

  // ─── restore-custom-files (#1854) ───────────────────────────────────────────
  // The counterpart to detect-custom-files. `backup_custom_files` copies
  // user-added files into <config-dir>/gsd-user-files-backup/ before the
  // clean-install wipe; until #1854 nothing ever read them back — the update
  // workflow just printed "Restore them after the update if needed" and moved
  // on. (`/gsd:update --reapply` covers the OTHER bucket: shipped files the
  // user MODIFIED, kept in gsd-local-patches/.)
  //
  // Two modes, both emitting the same JSON report:
  //   plan (default)  — walk the backup, run the compatibility pass, write nothing
  //   --apply         — same, then copy the eligible entries back
  //
  // Invariants: the backup is never deleted; a shipped file is never clobbered;
  // an existing differing file is never clobbered; one failed entry never
  // aborts the rest; nothing is written outside the config dir.
  const RESTORE_OUTCOME = Object.freeze({
    ELIGIBLE: 'eligible',
    RESTORED: 'restored',
    ALREADY_PRESENT: 'already_present',
    SKIPPED_DESTINATION_MANAGED: 'skipped_destination_managed',
    SKIPPED_DESTINATION_EXISTS: 'skipped_destination_exists',
    SKIPPED_COPY_FAILED: 'skipped_copy_failed',
    SKIPPED_UNSAFE_PATH: 'skipped_unsafe_path',
  });

  const RESTORE_WARNING = Object.freeze({
    DESTINATION_MANAGED: 'destination_managed',
    DESTINATION_EXISTS: 'destination_exists',
    MISSING_REFERENCED_PATH: 'missing_referenced_path',
    MISSING_REFERENCED_COMMAND: 'missing_referenced_command',
    FRONTMATTER_MISSING_FIELD: 'frontmatter_missing_field',
    WRITE_FAILED: 'write_failed',
    PROTECTED_PLACE: 'protected_place',
  });

  // Compatibility scanning reads backed-up files whole. Cap the read so a
  // stray large artifact in the backup cannot balloon memory; oversized files
  // still restore, they just skip the (advisory) content scan.
  const RESTORE_SCAN_MAX_BYTES = 1024 * 1024;
  const RESTORE_BACKUP_DIR_NAME = 'gsd-user-files-backup';

  // Referenced shipped paths (`@gsd-core/workflows/foo.md`) and slash commands
  // (`/gsd:plan-phase`) are the two references a custom skill most commonly
  // makes into GSD itself, and the two that a release most commonly renames.
  const RESTORE_GSD_PATH_RE = /gsd-core\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:md|cjs|js|json|sh)/g;
  const RESTORE_SLASH_COMMAND_RE = /\/gsd:[a-z0-9][a-z0-9-]*/g;

  /**
   * Walk the backup tree, refusing to follow symlinks. Returns entries in
   * stable sorted order; `unsafe` marks a link we saw but will not traverse
   * or copy (reported for auditability rather than silently dropped).
   */
  function collectBackupEntries(dir, baseDir, out) {
    let dirents;
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const fullPath = path.join(dir, entry.name);
      // Path separators are normalized unconditionally: backslash-shaped
      // relative paths reach Linux too (backups copied between machines).
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
      if (entry.isSymbolicLink()) {
        out.push({ relPath, unsafe: true });
        continue;
      }
      if (entry.isDirectory()) {
        collectBackupEntries(fullPath, baseDir, out);
        continue;
      }
      if (!entry.isFile()) continue;
      out.push({ relPath, unsafe: false });
    }
    return out;
  }

  // Why these three checks rather than security.cjs's `assertWithinRoot` /
  // `tryWithinRoot`: that seam resolves symlinks with realpathSync and then
  // tests containment, so a link whose target sits inside the config dir
  // passes. For a restore that is still wrong — writing through any link
  // overwrites whatever it points at instead of materializing a regular file
  // at the backed-up path. These checks reject links outright, which is
  // strictly stricter than assertWithinRoot/tryWithinRoot, not a
  // reimplementation of them. Do not "simplify" this to assertWithinRoot or
  // tryWithinRoot. Reviewed under epic #4636 Phase 3: the containment
  // DECISION now routes through the canonical lexical predicate
  // (`tryWithinRootLexical`, ADR-4650 decision 6); isInsideDir below still
  // treats target === root as NOT contained via its own extra `!==` check
  // (unlike every other containment implementation in this repo, which
  // treats target === root as contained) — that condition is this gate's
  // own and is layered on top of the shared predicate, not folded into it.

  /** True when `target` resolves strictly inside `root`. */
  function isInsideDir(root, target) {
    // Containment decision: canonical lexical predicate (ADR-4650 decision 6).
    // The extra `!==` condition is this gate's own: a restore must never
    // target the config directory itself, only something strictly inside it.
    if (path.resolve(target) === path.resolve(root)) return false;
    const { tryWithinRootLexical } = require('./lib/security.cjs');
    return tryWithinRootLexical(target, root) !== null;
  }

  /**
   * True when `target` itself exists and is a symlink. `fs.existsSync` and
   * `copyFileSync` both FOLLOW links, so a symlinked destination would let a
   * restore write through to the link's target — outside the config dir —
   * even though every ancestor is a real directory.
   */
  function isSymlinkPath(target) {
    try {
      return fs.lstatSync(target).isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * True when the deepest already-existing ancestor of `target` is a symlink.
   * A symlinked parent directory would let a copy land outside the config dir
   * even though the joined path looks contained.
   */
  function hasSymlinkedAncestor(root, target) {
    let cursor = path.dirname(path.resolve(target));
    const stop = path.resolve(root);
    while (cursor.length >= stop.length && cursor.startsWith(stop)) {
      let st;
      try {
        st = fs.lstatSync(cursor);
      } catch {
        cursor = path.dirname(cursor);
        if (cursor === stop) return false;
        continue;
      }
      if (st.isSymbolicLink()) return true;
      if (cursor === stop) return false;
      cursor = path.dirname(cursor);
    }
    return false;
  }

  /**
   * Best-effort compatibility pass of one backed-up file against the NEWLY
   * installed release. Every finding is advisory — a warning never blocks a
   * restore, it just travels with the entry into the report.
   */
  function scanRestoreCompatibility(srcPath, relPath, configDir) {
    const warnings = [];
    let size = 0;
    try {
      size = fs.statSync(srcPath).size;
    } catch {
      return warnings;
    }
    if (size > RESTORE_SCAN_MAX_BYTES) return warnings;

    let content;
    try {
      content = fs.readFileSync(srcPath, 'utf8');
    } catch {
      return warnings;
    }

    const missingPaths = new Set();
    for (const match of content.match(RESTORE_GSD_PATH_RE) || []) {
      if (!fs.existsSync(path.join(configDir, match))) missingPaths.add(match);
    }
    for (const missing of missingPaths) {
      warnings.push({
        code: RESTORE_WARNING.MISSING_REFERENCED_PATH,
        detail: `references ${missing}, which the installed release does not ship`,
      });
    }

    const missingCommands = new Set();
    for (const match of content.match(RESTORE_SLASH_COMMAND_RE) || []) {
      const verb = match.slice(match.indexOf(':') + 1);
      if (!fs.existsSync(path.join(configDir, 'commands', 'gsd', `${verb}.md`))) {
        missingCommands.add(match);
      }
    }
    for (const missing of missingCommands) {
      warnings.push({
        code: RESTORE_WARNING.MISSING_REFERENCED_COMMAND,
        detail: `references ${missing}, which the installed release does not provide`,
      });
    }

    // Skills and agents/commands are frontmatter-driven surfaces: a file the
    // runtime cannot parse is restored-but-dead, which is worth saying out loud.
    const base = relPath.split('/').pop();
    const isFrontmatterSurface = base === 'SKILL.md'
      || relPath.startsWith('agents/')
      || relPath.startsWith('commands/');
    if (isFrontmatterSurface) {
      // The block is the one the one fence owner finds (found while implementing #5105).
      const found = frontmatter.frontmatterRegion(content);
      const missingFields = [];
      if (!found || !found.terminated) {
        missingFields.push('name', 'description');
      } else {
        if (!/^name:\s*\S/m.test(found.region)) missingFields.push('name');
        if (!/^description:\s*\S/m.test(found.region)) missingFields.push('description');
      }
      if (missingFields.length > 0) {
        warnings.push({
          code: RESTORE_WARNING.FRONTMATTER_MISSING_FIELD,
          detail: `frontmatter is missing required field(s): ${missingFields.join(', ')}`,
        });
      }
    }

    return warnings;
  }

  function routeRestoreCustomFiles({ args, error }) {
    // Last-wins so a duplicated flag resolves rather than erroring, matching
    // the rest of the gsd-tools flag surface.
    const parsed = parseNamedArgsOrExit(args, specFor('restore-custom-files'), error);
    const configDirs = parsed['config-dir'];
    const configDir = configDirs[configDirs.length - 1];
    const apply = parsed.apply;

    if (configDir.trim() === '') {
      error('Usage: gsd-tools restore-custom-files --config-dir <path> [--apply]', ERROR_REASON.USAGE);
    }
    const resolvedConfigDir = path.resolve(configDir);
    if (!fs.existsSync(resolvedConfigDir)) {
      error(`Config directory not found: ${resolvedConfigDir}`, ERROR_REASON.USAGE);
    }

    // lstat, not stat: a symlinked backup root would let the walk read files
    // from anywhere on disk and present them as the user's own backup.
    const backupDir = path.join(resolvedConfigDir, RESTORE_BACKUP_DIR_NAME);
    let backupFound = false;
    try {
      backupFound = fs.lstatSync(backupDir).isDirectory();
    } catch {
      backupFound = false;
    }

    // The manifest describes what the NEW release ships. Without it the
    // destination-managed check has no source of truth — degrade to restoring
    // without that check rather than refusing to restore the user's own data.
    let manifestKeys = new Set();
    let manifestFound = false;
    const manifestPath = path.join(resolvedConfigDir, 'gsd-file-manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        // Shape, not just type (ADR-227): `files` must be a plain object for
        // its keys to mean "paths this release ships". An array or a scalar
        // yields numeric-index keys that silently match nothing, which would
        // report a usable manifest while the managed-path check is dead.
        const files = manifest && manifest.files;
        const isPlainObject = typeof files === 'object'
          && files !== null
          && !Array.isArray(files);
        if (isPlainObject) {
          manifestKeys = new Set(Object.keys(files));
          manifestFound = true;
        }
      } catch {
        manifestFound = false;
      }
    }

    const entries = [];
    for (const found of backupFound ? collectBackupEntries(backupDir, backupDir, []) : []) {
      const { relPath } = found;
      const srcPath = path.join(backupDir, relPath);
      const destPath = path.join(resolvedConfigDir, relPath);

      if (found.unsafe
        || !isInsideDir(resolvedConfigDir, destPath)
        || isSymlinkPath(destPath)
        || hasSymlinkedAncestor(resolvedConfigDir, destPath)) {
        entries.push({
          path: relPath,
          outcome: RESTORE_OUTCOME.SKIPPED_UNSAFE_PATH,
          warnings: [],
        });
        continue;
      }

      // #7875: gsd_run restores no settings file and no .git file.
      if (loadLib('./lib/write-target.cjs').isRestoreBarred(destPath)) {
        entries.push({
          path: relPath,
          outcome: RESTORE_OUTCOME.SKIPPED_UNSAFE_PATH,
          warnings: [{
            code: RESTORE_WARNING.PROTECTED_PLACE,
            detail: `${loadLib('./lib/io.cjs').printableArg(relPath)} is in a protected place; gsd_exec restore-custom-files can restore it`,
          }],
        });
        continue;
      }

      const warnings = scanRestoreCompatibility(srcPath, relPath, resolvedConfigDir);

      if (manifestFound && manifestKeys.has(relPath)) {
        warnings.unshift({
          code: RESTORE_WARNING.DESTINATION_MANAGED,
          detail: 'the installed release now ships this path — restoring would overwrite it',
        });
        entries.push({ path: relPath, outcome: RESTORE_OUTCOME.SKIPPED_DESTINATION_MANAGED, warnings });
        continue;
      }

      // An identical destination is a no-op restore, not a conflict: re-running
      // the restore after a successful one must stay quiet and idempotent. It
      // gets its own outcome so it is excluded from eligible_count — the update
      // workflow drives its restore question off that count (#4558).
      let destExists = false;
      let destDiffers = false;
      if (fs.existsSync(destPath)) {
        destExists = true;
        try {
          destDiffers = !fs.readFileSync(destPath).equals(fs.readFileSync(srcPath));
        } catch {
          destDiffers = true;
        }
      }
      if (destDiffers) {
        warnings.unshift({
          code: RESTORE_WARNING.DESTINATION_EXISTS,
          detail: 'a different file already exists at this path — restoring would overwrite it',
        });
        entries.push({ path: relPath, outcome: RESTORE_OUTCOME.SKIPPED_DESTINATION_EXISTS, warnings });
        continue;
      }
      if (destExists) {
        entries.push({ path: relPath, outcome: RESTORE_OUTCOME.ALREADY_PRESENT, warnings });
        continue;
      }

      if (!apply) {
        entries.push({ path: relPath, outcome: RESTORE_OUTCOME.ELIGIBLE, warnings });
        continue;
      }

      try {
        const seam = require('./lib/shell-command-projection.cjs');
        seam.platformEnsureDir(path.dirname(destPath));
        seam.platformCopyFileSync(srcPath, destPath);
        entries.push({ path: relPath, outcome: RESTORE_OUTCOME.RESTORED, warnings });
      } catch (err) {
        const code = err && err.code ? String(err.code) : 'ERROR';
        entries.push({
          path: relPath,
          outcome: RESTORE_OUTCOME.SKIPPED_COPY_FAILED,
          warnings: warnings.concat([{
            code: RESTORE_WARNING.WRITE_FAILED,
            detail: `could not write the destination [${code}] — the backup copy is unchanged`,
          }]),
        });
      }
    }

    const restoredCount = entries.filter(e => e.outcome === RESTORE_OUTCOME.RESTORED).length;
    const eligibleCount = entries.filter(
      e => e.outcome === RESTORE_OUTCOME.ELIGIBLE || e.outcome === RESTORE_OUTCOME.RESTORED,
    ).length;

    process.stdout.write(JSON.stringify({
      backup_dir: backupDir,
      backup_found: backupFound,
      manifest_found: manifestFound,
      applied: apply,
      entries,
      eligible_count: eligibleCount,
      restored_count: restoredCount,
      skipped_count: entries.length - eligibleCount,
      warning_count: entries.reduce((sum, e) => sum + e.warnings.length, 0),
    }, null, 2));
  }

  function routeFromGsd2({ args, cwd, raw, error, ctx }) {
    const gsd2Import = require('./lib/gsd2-import.cjs');
          gsd2Import.cmdFromGsd2(args.slice(1), ctx, raw);
  }

  async function routePromptBudget({ args, cwd, raw, error }) {
    const promptBudget = require('./lib/prompt-budget.cjs');

          // The spec reads every value flag first-wins and `--plan-file` as a repeatable list
          // (an occurrence without a value contributes nothing).
          const parsed = parseNamedArgsOrExit(args, specFor('prompt-budget'), error);
          const planFiles = parsed['plan-file'];
          const budgetStr = parsed.budget;
          const instructionsFile = parsed['instructions-file'];
          const roadmapFile = parsed['roadmap-file'];
          const outputPromptFile = parsed['output-prompt'];
          const outputMetadataFile = parsed['output-metadata'];
          const safetyMarginStr = parsed['safety-margin-pct'] || null;
          const projectMdHeadLinesStr = parsed['project-md-head-lines'] || null;
          const projectFile = parsed['project-file'];
          const contextFile = parsed['context-file'];
          const researchFile = parsed['research-file'];
          const requirementsFile = parsed['requirements-file'];

          // ── Validate required args ─────────────────────────────────────────
          // Presence of the required flags is enforced by the spec's requiredFlags.
          const budget = parseInt(budgetStr, 10);
          if (!Number.isFinite(budget) || budget <= 0) {
            throw new ExitError(1, 'Error: --budget must be a positive integer');
          }

          // ── Validate and read required files ──────────────────────────────
          async function readRequired(filePath, flagName) {
            const resolved = path.resolve(filePath);
            try {
              return await fs.promises.readFile(resolved, 'utf8');
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                throw new ExitError(1, `Error: file not found for ${flagName}: ${resolved}`);
              }
              throw new ExitError(1, `Error: cannot read file for ${flagName}: ${resolved}`);
            }
          }

          async function readOptional(filePath) {
            if (!filePath) return null;
            const resolved = path.resolve(filePath);
            try {
              return await fs.promises.readFile(resolved, 'utf8');
            } catch (err) {
              if (err && err.code === 'ENOENT') return null;
              throw new ExitError(1, `Error: cannot read optional file: ${resolved}`);
            }
          }

          const instructions = await readRequired(instructionsFile, '--instructions-file');
          const roadmap = await readRequired(roadmapFile, '--roadmap-file');
          const plans = await Promise.all(planFiles.map(async (p) => {
            const resolved = path.resolve(p);
            try {
              const content = await fs.promises.readFile(resolved, 'utf8');
              return { file: path.basename(p), content };
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                throw new ExitError(1, `Error: plan file not found: ${resolved}`);
              }
              throw new ExitError(1, `Error: cannot read plan file: ${resolved}`);
            }
          }));

          const projectMd = await readOptional(projectFile);
          const context = await readOptional(contextFile);
          const research = await readOptional(researchFile);
          const requirements = await readOptional(requirementsFile);

          // ── Build options ─────────────────────────────────────────────────
          const options = {};
          if (safetyMarginStr !== null) {
            const pct = parseInt(safetyMarginStr, 10);
            if (Number.isFinite(pct)) options.safetyMarginPct = pct;
          }
          if (projectMdHeadLinesStr !== null) {
            const lines = parseInt(projectMdHeadLinesStr, 10);
            if (Number.isFinite(lines)) options.projectMdHeadLines = lines;
          }

          // ── Call applyBudget ──────────────────────────────────────────────
          const sections = { instructions, roadmap, plans, projectMd, context, research, requirements };
          const { prompt, metadata } = promptBudget.applyBudget({ sections, budget, options });

          // ── Write outputs ─────────────────────────────────────────────────
          const { platformWriteInPlaceSync } = require('./lib/shell-command-projection.cjs');
          platformWriteInPlaceSync(path.resolve(outputMetadataFile), JSON.stringify(metadata, null, 2));
          platformWriteInPlaceSync(path.resolve(outputPromptFile), prompt);

          if (metadata.hardFailed) {
            throw new ExitError(2);
          }
  }

  // `gsd_run query context-predicates` — selector surface for the CONTEXT.md
  // predicate fact-store (ADR-1671, #2928 Phase 1 row S9). Parses the
  // repo-root CONTEXT.md LIVE via the compiled context-predicates.cjs on
  // every call — it never reads the committed docs/CONTEXT-INDEX.json (that
  // artifact is a CI drift-guard byproduct, not a query source, so it can
  // never go stale relative to the live predicates it answers about).
  //
  // Selectors: --class <CLASS>, --prefix <dotted.prefix>, --contains <text>.
  // At least one is required. When more than one is given they are ANDed
  // together — the same documented precedence selectPredicates() itself
  // implements (see context-predicates.cjs doc comment: "Select predicates
  // by one or more optional criteria (ANDed together)"); no selector is
  // silently dropped or overridden by another.
  //
  // Flags are read through the CLI surface spec (`context-predicates`): the three
  // known flags are recognized in both the space-separated `--flag value`
  // form and the inline-assignment `--flag=value` form (the latter is the
  // escape hatch for a flag-shaped selector value, e.g. `--contains=--dry-run`
  // — #2928 review finding C; the space-separated form has no such escape by
  // design, since a following `--...` token always reads as a missing value).
  // `--class=` (empty value) and `--class==A` (double-equals typo shape)
  // are rejected the same way under either form. On a duplicate flag the
  // FIRST occurrence wins, which is deterministic across repeated invocations
  // with identical argv.
  //
  // Prototype-pollution safety: selector values are only ever compared via
  // `===`/`.startsWith()`/`.includes()` against ordinary string fields — this
  // route never uses a user-supplied string as an object property key
  // (`obj[userValue] = ...`), so `--class __proto__` / `constructor` /
  // `prototype` are just non-matching ordinary strings, not property-access
  // vectors. The parsed flags are an object keyed only by the spec's own fixed
  // flag names, never by user input.
  function routeContextPredicates({ args, cwd, raw, error }) {
    const { parsePredicates, selectPredicates } = require('./lib/context-predicates.cjs');

    // The spec reads `--flag value` and `--flag=value`, refuses a selector that is present
    // without a value (a following `--...` token reads as missing, `--class=` is empty), and
    // keeps the FIRST occurrence of a duplicate.
    const parsed = parseNamedArgsOrExit(args, specFor('context-predicates'), error);
    const hasClass = parsed.class !== null;
    const hasPrefix = parsed.prefix !== null;
    const hasContains = parsed.contains !== null;

    if (!hasClass && !hasPrefix && !hasContains) {
      error(
        'Usage: gsd-tools query context-predicates --class <CLASS> | --prefix <dotted.prefix> | --contains <text> ' +
        '(selectors are ANDed when combined)',
        ERROR_REASON.USAGE,
      );
      return;
    }

    const opts = {};
    if (hasClass) opts.klass = parsed.class;
    if (hasPrefix) opts.prefix = parsed.prefix;
    if (hasContains) opts.contains = parsed.contains;

    const contextMdPath = path.join(__dirname, '..', '..', 'CONTEXT.md');
    let markdown;
    try {
      markdown = fs.readFileSync(contextMdPath, 'utf8');
    } catch (err) {
      error(`context-predicates: cannot read ${contextMdPath}: ${err && err.message}`, ERROR_REASON.USAGE);
      return;
    }

    const { predicates } = parsePredicates(markdown);
    const matches = selectPredicates(predicates, opts);

    output({ matched: matches.length, predicates: matches }, raw);
  }

  function routeUpdateContext({ args, cwd, raw, error }) {
    // #498: resolve the installed GSD version, scope, runtime, and config dir
          // for /gsd:update. Replaces ~280 lines of inline bash in update.md with a
          // tested projection. Emits the contract as JSON: { installedVersion,
          // scope, runtime, gsdDir }. Optional --config-dir / --runtime carry the
          // workflow's execution_context hints (the one thing only it can know).
          const { loadUpdateContext } = require('./lib/update-context.cjs');
          // `--json` is declared but unread: JSON is the only output, accepted for symmetry.
          const ucParsed = parseNamedArgsOrExit(args, specFor('update-context'), error);
          const ctx = loadUpdateContext({
            preferredConfigDir: ucParsed['config-dir'] ?? '',
            preferredRuntime: ucParsed.runtime ?? '',
          });
          process.stdout.write(JSON.stringify(ctx) + '\n');
  }

  async function routeClassifyConfidence({ args, cwd, raw, error }) {
    const researchProvider = require('./lib/research-provider.cjs');
          // `--provider` is a required flag of the spec; the seam refuses a missing or flag-shaped one.
          const ccParsed = parseNamedArgsOrExit(args, specFor('classify-confidence'), error);
          const provider = ccParsed.provider;
          const verified = ccParsed.verified;
          const pkg = ccParsed.package;
          const ecosystem = ccParsed.ecosystem;
          let legitimacyVerdict = null;
          if (pkg) {
            const VALID_ECOSYSTEMS = new Set(['npm', 'pypi', 'crates']);
            if (!ecosystem || !VALID_ECOSYSTEMS.has(ecosystem)) {
              error('Usage: gsd-tools query classify-confidence --provider <id> [--package <name> --ecosystem <npm|pypi|crates>] [--verified]', ERROR_REASON.USAGE);
            }
            const pkgLegitimacy = require('./lib/package-legitimacy.cjs');
            const results = await pkgLegitimacy.checkPackages({ ecosystem, packages: [pkg] }, {});
            legitimacyVerdict = results[0] ? results[0].verdict : null;
          }
          const confidence = researchProvider.classifyConfidence({ provider, verifiedAgainstOfficial: verified, legitimacyVerdict });
          output({ provider, package: pkg || null, ecosystem: ecosystem || null, legitimacyVerdict, verified, confidence }, raw);
  }

  async function routePackageLegitimacy({ args, cwd, raw, error }) {
    const pkgLegitimacy = require('./lib/package-legitimacy.cjs');
          const subcommand = args[1];
          if (subcommand !== 'check') {
            error('Unknown package-legitimacy subcommand. Available: check', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
          // `--ecosystem` is a required flag of the spec; an unknown --flag is a usage error
          // (it is never skipped along with the next arg).
          const plSpec = specFor('package-legitimacy.check');
          const ecosystem = parseNamedArgsOrExit(args, plSpec, error).ecosystem;
          const VALID_ECOSYSTEMS = new Set(['npm', 'pypi', 'crates']);
          if (!VALID_ECOSYSTEMS.has(ecosystem)) {
            error('Usage: gsd-tools package-legitimacy check --ecosystem <npm|pypi|crates> <pkg1> ...', ERROR_REASON.USAGE);
          }
          // Every non-flag word past `check` that is not the --ecosystem value is a package name.
          const packages = positionalWords(args, plSpec, 2);
          if (packages.length === 0) {
            error('Usage: gsd-tools package-legitimacy check --ecosystem <eco> <pkg1> <pkg2> ...', ERROR_REASON.USAGE);
          }
          let pkgResults;
          try {
            pkgResults = await pkgLegitimacy.checkPackages({ ecosystem, packages }, {});
          } catch (pkgErr) {
            error(`package-legitimacy: ${pkgErr && pkgErr.message ? pkgErr.message : String(pkgErr)}`, ERROR_REASON.UNKNOWN);
          }
          output(pkgResults, raw);
  }

  function routeEffort({ args, cwd, raw, error, ctx }) {
    const subcommand = args[1];
          if (subcommand === 'sync') {
            const effortSyncParsed = parseNamedArgsOrExit(args, specFor('effort.sync'), error);
            // Preview is the default; `--apply` writes. When both are given the preview wins, so a
            // contradictory argv never writes.
            const dryRun = !effortSyncParsed.apply || effortSyncParsed['dry-run'];
            commands.cmdEffortSync(ctx, raw, {
              dryRun,
              configDir: effortSyncParsed['config-dir'] ?? undefined,
              runtime: effortSyncParsed.runtime ?? undefined,
            });
          } else {
            error('Unknown effort subcommand. Available: sync', ERROR_REASON.SDK_UNKNOWN_COMMAND);
          }
  }

  function routeUserStory({ args, cwd, raw, error }) {
    const subcommand = args[1];
          if (subcommand !== 'validate') {
            error(`Unknown user-story subcommand: ${printableArg(String(subcommand || '(none)'))}. Available: validate`, ERROR_REASON.SDK_UNKNOWN_COMMAND);
            return;
          }

          const parsed = parseNamedArgsOrExit(args, specFor('user-story.validate'), error);

          const story = parsed.story || '';

          // Canonical extraction regex — requires non-whitespace content in each slot
          // (\S.*? ensures the slot isn't whitespace-only).
          // Named groups: role / capability / outcome.
          const USER_STORY_RE = /^As a (\S.*?), I want to (\S.*?), so that (\S.*?)\.$/;

          const errors = [];
          const trimmed = story.trim();
          let slots = null;

          if (!trimmed) {
            errors.push('Story is empty. Required format: "As a [role], I want to [capability], so that [outcome]."');
          } else {
            // Per-clause guards produce targeted, actionable error messages before
            // attempting the full regex. Guards are ordered: role → capability → outcome → period.
            if (!/^As a \S/i.test(trimmed)) {
              errors.push('Story must start with "As a [user role]," (role must be non-empty).');
            }
            if (!/, I want to \S/i.test(trimmed)) {
              errors.push('Story must include ", I want to [capability]," (capability must be non-empty).');
            }
            if (!/, so that \S/i.test(trimmed)) {
              errors.push('Story must include ", so that [outcome]." (outcome must be non-empty).');
            }
            if (!trimmed.endsWith('.')) {
              errors.push('Story must end with a period (.).');
            }
            // Full-regex check only when per-clause guards all passed — avoids
            // redundant "format mismatch" noise on top of specific error messages.
            if (errors.length === 0) {
              const m = USER_STORY_RE.exec(trimmed);
              if (!m) {
                errors.push('Story does not match the canonical format: "As a [role], I want to [capability], so that [outcome]."');
              } else {
                slots = { role: m[1], capability: m[2], outcome: m[3] };
              }
            }
          }

          output({ valid: errors.length === 0, errors, slots }, raw);
  }

  function routeDriftGuard({ args, cwd, raw, error, ctx }) {
    // ADR-22: deterministic authority resolution + severity classification.
          // Subcommands:
          //   drift-guard authority                          → effective authority string
          //   drift-guard severity --status <S> [--authority <A>]  → {severity, hardBlock}
          const subcommand = args[1];
          const DRIFT_GUARD_SUBCOMMANDS = ['authority', 'severity', 'phase-status'];
          const parsed = DRIFT_GUARD_SUBCOMMANDS.includes(subcommand)
            ? parseNamedArgsOrExit(args, specFor(`drift-guard.${subcommand}`), error)
            : null;

          // Read config.json directly for both plan_review.source_grounding_authority
          // and intel.enabled. Neither key is in the config-loader.cjs whitelist that
          // config-loader.cjs's loadConfig() whitelist does not return; plan_review is only in config.cjs's private
          // buildConfig(), and intel is a federated capability config key.
          let configuredAuthority = 'grep';
          let intelEnabled = false;
          try {
            const { projectConfigPath } = require('./lib/planning-workspace.cjs');
            const cfgPath = projectConfigPath(ctx);
            // #5759: bounded regular-file read — a FIFO/device/oversized config throws to the
            // catch below (defaults apply) instead of blocking; null is an absent file.
            const rawCfgText = require('./lib/config-file-read.cjs').readConfigFileBounded(cfgPath);
            if (rawCfgText !== null) {
              const rawCfg = JSON.parse(rawCfgText);
              if (rawCfg && rawCfg.plan_review && rawCfg.plan_review.source_grounding_authority) {
                configuredAuthority = String(rawCfg.plan_review.source_grounding_authority);
              }
              if (rawCfg && rawCfg.intel && rawCfg.intel.enabled === true) {
                intelEnabled = true;
              }
            }
          } catch {
            // not fatal — defaults apply
          }

          const effectiveAuthority = getEffectiveAuthority(configuredAuthority, intelEnabled);

          if (subcommand === 'authority') {
            // Pass rawValue as 3rd arg so --raw returns unquoted string (not JSON)
            output(effectiveAuthority, raw, effectiveAuthority);
            return;
          }

          if (subcommand === 'severity') {
            const statusVal = parsed.status;
            const authorityForClassify = parsed.authority || effectiveAuthority;
            const result = classifyDriftSeverity({ status: statusVal, authority: authorityForClassify });
            output(result, raw);
            return;
          }

          if (subcommand === 'phase-status') {
            // #1956: deterministic STATE.md-vs-ROADMAP.md phase-status drift.
            const { planningDir, resolvePhaseIdConvention } = require('./lib/planning-workspace.cjs');
            const { stateExtractField, stateCurrentPositionSlice } = require('./lib/state-document.cjs');
            const { locateRoadmapProgress } = require('./lib/roadmap-progress.cjs');
            const { phaseKeyFromProse } = require('./lib/phase-id.cjs');
            // STATE.md's YAML frontmatter carries its own lowercase `status:`
            // scalar ahead of the body's `## Current Position` prose "Status:"
            // line; stateExtractField's non-scoped regex would otherwise match
            // that frontmatter line first (it comes first in the file) and
            // silently report the wrong value. Strip frontmatter so extraction
            // is scoped to the body.
            const { stripFrontmatter } = require('./lib/frontmatter.cjs');

            const phaseArg = parsed.phase || undefined;

            const dir = planningDir(ctx);
            const phaseConvention = resolvePhaseIdConvention(ctx);
            const proseKey = (value) => phaseKeyFromProse(value, undefined, phaseConvention);
            const statePath = path.join(dir, 'STATE.md');
            const roadmapPath = path.join(dir, 'ROADMAP.md');

            let stateContent = null;
            try {
              stateContent = fs.readFileSync(statePath, 'utf-8');
            } catch {
              // missing_state below
            }
            if (stateContent === null) {
              const phase = phaseArg !== undefined ? proseKey(phaseArg) : null;
              output({
                verdict: 'uncheckable',
                reason: 'missing_state',
                phase,
                stateStatus: null,
                roadmapStatus: null,
                authority: 'STATE.md',
              }, raw);
              return;
            }

            let roadmapContent = null;
            try {
              roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
            } catch {
              // missing_roadmap below
            }

            const stateBody = stripFrontmatter(stateContent);
            // #1956 fix: scope extraction to `## Current Position` (or `###`
            // in the bootstrap template) so a historical `Phase:` / `Status:`
            // line in an archive section (e.g. `## Session Continuity
            // Archive`) can't shadow the real one — same #2956 scope state.cts
            // uses for current_phase, via the shared owner in
            // state-document.cjs.
            //
            // Deliberately NO whole-body fallback here. `state.cts`'s WRITE
            // path falls back to the whole body when no Current Position
            // heading is found (legacy behavior it must preserve for
            // backward-compatible writes) — but that fallback is wrong for a
            // READ that feeds a drift finding: a STATE.md with no Current
            // Position heading is exactly the shape that let a stray historical
            // `Status:` line elsewhere in the body shadow the real value and
            // fabricate a 'drifted' verdict. A guess is worse than an
            // abstention for a drift detector, so an absent Current Position
            // section reports 'uncheckable' instead of guessing from the whole
            // document.
            const currentPositionBody = stateCurrentPositionSlice(stateBody);
            if (currentPositionBody === null) {
              const phase = phaseArg !== undefined ? proseKey(phaseArg) : null;
              output({
                verdict: 'uncheckable',
                reason: 'no_current_position',
                phase,
                stateStatus: null,
                roadmapStatus: null,
                authority: 'STATE.md',
              }, raw);
              return;
            }

            // Resolve the target phase: --phase if given, else whatever
            // STATE.md's Current Position reports as current.
            const phase = phaseArg !== undefined
              ? proseKey(phaseArg)
              : proseKey(stateExtractField(currentPositionBody, 'Phase'));

            if (roadmapContent === null) {
              output({
                verdict: 'uncheckable',
                reason: 'missing_roadmap',
                phase,
                stateStatus: null,
                roadmapStatus: null,
                authority: 'STATE.md',
              }, raw);
              return;
            }

            const stateStatus = stateExtractField(currentPositionBody, 'Status');

            // #1956/#2012: scoped to `## Progress` first (decoy-avoidance) — the
            // Progress owner's rule (roadmap-progress.cts), shared with every reader and writer (#5762).
            const { table } = locateRoadmapProgress(roadmapContent);
            const matchedRow = table
              ? table.rows.find((row) => proseKey(row.Phase) === phase && phase !== null)
              : undefined;

            if (!matchedRow) {
              const result = comparePhaseStatus({ stateStatus, roadmapStatus: null });
              output({
                verdict: 'uncheckable',
                reason: 'phase_not_in_roadmap',
                phase,
                stateStatus,
                roadmapStatus: null,
                stateRank: result.stateRank,
                roadmapRank: result.roadmapRank,
                authority: 'STATE.md',
              }, raw);
              return;
            }

            const roadmapStatus = matchedRow.Status;
            // #5060: normalize the raw Status cell through the Phase Status
            // Module's `matchRoadmapStatusCell` owner before comparing ranks —
            // this recognizes a cell with trailing operator prose after its
            // leading token (e.g. "Complete — shipped") the same way the
            // ROADMAP writers/readers already do, rather than requiring the
            // WHOLE cell to equal a bare token. The raw `roadmapStatus` in the
            // output stays untouched — only the comparison input changes.
            const { matchRoadmapStatusCell } = require('./lib/phase-status.cjs');
            const matched = matchRoadmapStatusCell(roadmapStatus);
            const result = comparePhaseStatus({
              stateStatus,
              roadmapStatus: matched ? matched.token.toLowerCase() : roadmapStatus,
            });
            output({
              verdict: result.verdict,
              phase,
              stateStatus,
              roadmapStatus,
              stateRank: result.stateRank,
              roadmapRank: result.roadmapRank,
              authority: 'STATE.md',
            }, raw);
            return;
          }

          error(
            `Unknown drift-guard subcommand: ${printableArg(String(subcommand || '(none)'))}. Available: authority, severity, phase-status`,
            ERROR_REASON.SDK_UNKNOWN_COMMAND,
          );
  }


/**
 * #3275: resolve a DECLARED command name to the file a spawn can actually start.
 *
 * Lane descriptors (src/review-lane-descriptor.cts) declare BARE, platform-unaware
 * binary names ('codex', 'gemini', 'kimi', 'agy'), and `review-lane invoke`'s
 * `deps.spawn` + `deps.hasBinary` both need the on-disk form of that name. Before
 * this helper existed they disagreed: `hasBinary` scanned PATH WITH PATHEXT (so
 * probes reported lanes AVAILABLE on Windows) while `spawn` received the bare name
 * — `CreateProcess` performs no PATHEXT resolution, so every spawn-transport lane
 * ENOENT'd there, and the #3086 `.cmd`/`.bat` cmd.exe mediation gate never fired
 * because the declared name never carried an extension. One shared resolver is the
 * only shape that cannot drift back apart.
 *
 * win32: tries PATHEXT entries ONLY — never the bare name. npm global installs
 * drop an EXTENSIONLESS POSIX sh shim (`...\npm\codex`) next to `codex.CMD`; a
 * bare-name-first scan resolves to it, the mediation gate sees no `.cmd`, and the
 * ENOENT returns unchanged (field-reported on Windows 11 — see the #3275 issue
 * comment pinning exactly this pitfall).
 *
 * POSIX: answers EXISTENCE only (the old `hasBinary` contract, preserved
 * byte-for-byte) by scanning PATH for the bare name. `deps.spawn` does NOT consult
 * this on POSIX — the bare name goes to spawnSync unchanged and Node's own PATH
 * search does the work, so macOS/Linux behavior is untouched (#3275 acceptance).
 *
 * Path-like names (any '/' or '\') bypass the PATH scan: the name is already an
 * address, so it passes through when the file exists and is a file.
 *
 * #3411: the scan itself now lives in the declared platform seam
 * (`src/shell-command-projection.cts` → `resolveExecutableBinary`). This function is
 * the `bin/` entry point onto it and holds no copy of the logic — `CONTEXT.md`
 * declares that file "All OS-facing I/O; single platform seam", and a private
 * duplicate here is what made it untrue.
 */
function resolveSpawnBinary(name, platform = process.platform, env = process.env) {
  const { resolveExecutableBinary } = require('./lib/shell-command-projection.cjs');
  return resolveExecutableBinary(name, { platform, env });
}

const HOST_COMMAND_ROUTERS = {
  // Each entry wraps its `route*Command` router so it receives the module-scope
  // lib the old `case` arm passed, plus the per-dispatch context
  // { args, cwd, raw, error }. Closes over module-scope libs (state/phase/…)
  // exactly as the old inline arms did — byte-identical dispatch.
  state: (ctx) => routeStateCommand({ state, ...ctx }),
  phase: (ctx) => routePhaseCommand({ phase, ...ctx }),
  roadmap: (ctx) => routeRoadmapCommand({ roadmap, ...ctx }),
  verify: (ctx) => routeVerifyCommand({ verify, ...ctx }),
  // validate additionally binds the module-scope `output` emitter.
  validate: (ctx) => routeValidateCommand({ verify, output, ...ctx }),
  // init preserves the #1688 stale-bake warning (best-effort, swallowed) that
  // ran before the router in the old `case 'init':` arm.
  init: (ctx) => {
    try { warnIfStaleBake(ctx.cwd); } catch { /* guard must never break init */ }
    routeInitCommand({ init, ...ctx, run: runInput(ctx.ctx, ctx.workstreamContext), dispatchCapacity: resolveDispatchCapacity });
  },
  // capability → routeCapabilityCommand (ADR-2346 P2). The router is async
  // (install/upgrade/consent ops await the lifecycle); dispatchHostCommand
  // awaits it. The router imports its own io/cli-exit/deps, so no module
  // injection needed — it receives {args,cwd,raw} (+error, ignored).
  capability: routeCapabilityCommand,
  // ADR-2346 P3: resolve/git/config/research host routers. Each body was
  // relocated verbatim from its `case` arm to a module-scope function above.
  'resolve-model': routeResolveModel,
  'resolve-granularity': routeResolveGranularity,
  'resolve-execution': routeResolveExecution,
  git: routeGit,
  'config-ensure-section': routeConfigEnsureSection,
  'config-set': routeConfigSet,
  'config-set-model-profile': routeConfigSetModelProfile,
  'config-get': routeConfigGet,
  // Phase-effort estimation (#2630, ADR-2629). A PAIR of verbs, so leaves
  // rather than a family — ADR-2346 promotes to a family only at >=3.
  'estimate-check': ({ args, cwd, raw, ctx }) => estimateCli.cmdEstimateCheck(ctx, args.slice(1), raw),
  'estimate-calibration': ({ args, cwd, raw, ctx }) => {
    parseNamedArgsOrExit(args, specFor('estimate-calibration'), error);
    estimateCli.cmdEstimateCalibration(ctx, args.slice(1), raw);
  },
  // #3418: writes `last_mapped_commit` into every codebase-map document that
  // exists, closing the loop drift.cjs was built for. A LEAF verb rather than a
  // `verify` subcommand on purpose -- the verify family is read-only by
  // contract and this one mutates; ADR-2346 promotes a leaf to a family only at
  // >=3 verbs, and this is one.
  'stamp-codebase-map': ({ args, raw, error, ctx }) => {
    const { files } = parseNamedArgsOrExit(args, specFor('stamp-codebase-map'), error);
    // The spec reads a bare `--files` as '' and an absent one as null, so a bare
    // `--files` (an unquoted empty shell variable) hits the empty-filter refusal
    // instead of widening to all seven.
    const only = files !== null
      ? files.split(',').map((f) => f.trim()).filter(Boolean)
      : undefined;
    verify.cmdStampCodebaseMap(ctx, raw, only);
  },
  'estimate-calibrate': ({ args, cwd, raw, ctx }) => {
    parseNamedArgsOrExit(args, specFor('estimate-calibrate'), error);
    estimateCli.cmdEstimateCalibrate(ctx, args.slice(1), raw);
  },
  'config-new-project': routeConfigNewProject,
  'config-save-defaults': routeConfigSaveDefaults,
  'config-path': routeConfigPath,
  'migrate-config': routeMigrateConfig,
  'research-store': routeResearchStore,
  'research-plan': routeResearchPlan,
  // ADR-2346 P4: all remaining leaf commands
    'agent': routeAgent,
    'smart-entry': routeSmartEntry,
    'check': routeCheck,
    'find-phase': routeFindPhase,
    // #4906 Phase 5 (#4661): commit-scope selection for /gsd:undo --phase/--plan.
    'select-revert-commits': routeSelectRevertCommits,
    'commit': routeCommit,
    'check-commit': routeCheckCommit,
    'commit-docs-guard': routeCommitDocsGuard,
    'project-context': routeProjectContext,
    'commit-to-subrepo': routeCommitToSubrepo,
    'pr-subrepo': routePrSubrepo,
    'verify-summary': routeVerifySummary,
    'template': routeTemplate,
    'task': routeTask,
    'frontmatter': routeFrontmatter,
    'eval': routeEval,
    'verification': routeVerification,
    'generate-slug': routeGenerateSlug,
    'current-timestamp': routeCurrentTimestamp,
    'runtime-identity': routeRuntimeIdentity,
    'lane-evidence-clear': routeLaneEvidenceClear,
    'lane-evidence-persist': routeLaneEvidencePersist,
    'lane-evidence-read': routeLaneEvidenceRead,
    'project-instruction-file': routeProjectInstructionFile,
    'list-todos': routeListTodos,
    'list-seeds': routeListSeeds,
    'verify-path-exists': routeVerifyPathExists,
    'quick-tasks-append': routeQuickTasksAppend,
    'quick-tasks-task-json': routeQuickTasksTaskJson,
    'quick-tasks-migrate': routeQuickTasksMigrate,
    'quick-tasks-log': routeQuickTasksLog,
    // #3676 (Phase 4, epic #3344): quick-batch coordination verbs.
    'quick-batch': (call) => routeQuickBatchCommand({ ...call, run: runInput(call.ctx, call.workstreamContext) }),
    run: routeRunCommand,
    'normalize-test-command': routeNormalizeTestCommand,
    'resolve-package-manager': routeResolvePackageManager,
    'dispatch-should-flatten': routeDispatchShouldFlatten,
    'dispatch-isolation': routeDispatchIsolation,
    'dispatch-capacity': routeDispatchCapacity,
    'inspect-dispatch-isolation': routeInspectDispatchIsolation,
    'record-dispatch-isolation': routeRecordDispatchIsolation,
    'resolve-dispatch-type': routeResolveDispatchType,
    'resolve-agent': routeResolveAgent,
    'agent-skills': routeAgentSkills,
    'skill-manifest': routeSkillManifest,
    'history-digest': routeHistoryDigest,
    'phases': routePhases,
    // #2790: read-only schema-v1 planning snapshot. The router imports its own
    // io/planning-inspect deps, so it needs no module injection — it receives
    // { args, cwd, raw, error } and ignores the rest of the dispatch context.
    'planning': routePlanningCommand,
    'assumption-delta': routeAssumptionDelta,
    'requirements': routeRequirements,
    'gap-analysis': routeGapAnalysis,
    'milestone': routeMilestone,
    'progress': routeProgress,
    'uat': routeUat,
    'ingest-docs': routeIngestDocs,
    'stats': routeStats,
    'todo': routeTodo,
    'scaffold': routeScaffold,
    'loop': routeLoop,
    'phase-plan-index': routePhasePlanIndex,
    'state-snapshot': routeStateSnapshot,
    'summary-extract': routeSummaryExtract,
    'websearch': routeWebsearch,
    'workstream': routeWorkstream,
    'worktree': routeWorktree,
    'docs-init': routeDocsInit,
    'learnings': routeLearnings,
    'teams-status': routeTeamsStatus,
    'detect-custom-files': routeDetectCustomFiles,
    'restore-custom-files': routeRestoreCustomFiles,
    'from-gsd2': routeFromGsd2,
    'prompt-budget': routePromptBudget,
    'context-predicates': routeContextPredicates,
    'review-lane': routeReviewLane,
    'review': routeReview,
    'review-scope': routeReviewScope,
    'update-context': routeUpdateContext,
    'classify-confidence': routeClassifyConfidence,
    'package-legitimacy': routePackageLegitimacy,
    'effort': routeEffort,
    'user-story': routeUserStory,
    'drift-guard': routeDriftGuard,
    'windows': routeWindows,
    'skills-root': routeSkillsRoot,
    'skills-sync': routeSkillsSync,
};

// Returns true when consumed (suppress "Unknown command"), false to fall
// through. Prototype-pollution-safe: own-property lookup rejects
// `__proto__`/`constructor`/`prototype` command keys (same guard as
// dispatchCapabilityCommand).
function dispatchHostCommand({ command, args, cwd, raw, error, defaultValue, workstreamContext, invokingCwd, ctx, commandStartedAt }) {
  if (
    command === '__proto__' ||
    command === 'constructor' ||
    command === 'prototype'
  ) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(HOST_COMMAND_ROUTERS, command)) {
    return false;
  }
  const router = HOST_COMMAND_ROUTERS[command];
  if (typeof router !== 'function') return false;
  // An async host router (e.g. capability's install/upgrade ops) returns a
  // promise; this returns a promise of `true` for it, so runCommand waits. A
  // sync router returns a plain value and this returns plain `true` (#6333):
  // the whole chain up to main() finishes synchronously for those, which is
  // what lets runCliSync serve them.
  // `invokingCwd` (#4906/#4465): the pre-worktree-remap cwd, for the rare
  // router (currently only `select-revert-commits`) whose own git operation
  // must see the INVOKING worktree's HEAD, never the main-worktree remap
  // every other router legitimately wants via `cwd`. Optional — callers/tests
  // that omit it (every existing one) leave routers that don't read it
  // byte-unaffected.
  // `ctx` (#6043): the ProjectContext main() resolved once; routers that take a
  // named root (commit, project-context) read it, the rest ignore it.
  refuseAsyncInSyncCall(command, isAsyncHostCommand(command));
  const routed = router({ args, cwd, raw, error, defaultValue, workstreamContext, invokingCwd, ctx, commandStartedAt });
  if (isThenable(routed)) {
    if (syncOnlyCall) {
      // A router that is not on the async list returned a promise during a
      // synchronous call. Its work has started and may already have changed
      // files, so this is not the clean refusal above: the call fails with
      // `in_process_async_started`, which no caller may answer by running the
      // command again. The remedy is to declare the router asynchronous. The
      // cell is set first, so the call is reported as started whatever the
      // thenable does next. Its outcome belongs to nobody: Promise.resolve
      // adopts it (a `then` that throws becomes a rejection), and the
      // rejection is handled so it cannot end the host as an unhandled one.
      globalThis[SYNC_REFUSED_KEY] = { started: command };
      Promise.resolve(routed).then(() => undefined, () => undefined);
      throw new ExitError(1);
    }
    return routed.then(() => true);
  }
  return true; // consumed — don't emit "Unknown command"
}

// ─── #6333: one dispatch chain, synchronous where the command is ─────────────

function isThenable(value) {
  return value !== null && typeof value === 'object' && typeof value.then === 'function';
}

function isAsyncFunction(fn) {
  return typeof fn === 'function' && fn.constructor !== undefined && fn.constructor.name === 'AsyncFunction';
}

/** `fn(value)` now for a plain value, or after it for a promise. */
function afterMaybe(value, fn) {
  return isThenable(value) ? value.then(fn) : fn(value);
}

// True for the length of a runCliSync call and at no other time. A variable of
// this module and not a global cell: nothing outside this file, a capability
// module included, can make the binary refuse its own asynchronous commands.
let syncOnlyCall = false;
// How main tells runInProcessSync that it refused. A `gsd.*` cell, so the
// in-process seam clears and restores it with the rest. Only that seam reads it.
const SYNC_REFUSED_KEY = Symbol.for('gsd.cli.syncRefused');

/**
 * In a runCliSync call, refuse a command that cannot finish synchronously.
 * Called before an async router runs, so no asynchronous work is started that
 * would outlive the call; called again if a router that is not declared async
 * returned a promise anyway, where the work has started and the refusal is
 * the loud signal that the router belongs on the async list.
 */
function refuseAsyncInSyncCall(command, isAsync) {
  if (!isAsync || !syncOnlyCall) return;
  globalThis[SYNC_REFUSED_KEY] = command;
  throw new ExitError(1);
}

// Routers that are not declared `async` but return a promise for some of
// their subcommands. A command listed here is refused by runCliSync before
// its router runs. The parity suite fails when a command that returned a
// promise is missing from this list.
const MAYBE_ASYNC_HOST_COMMANDS = new Set(['capability']);

function isAsyncHostCommand(command) {
  return MAYBE_ASYNC_HOST_COMMANDS.has(command) || isAsyncFunction(HOST_COMMAND_ROUTERS[command]);
}

/** Top-level commands runCliSync cannot serve (fresh array each call). */
function asyncHostCommandNames() {
  return Object.keys(HOST_COMMAND_ROUTERS).filter(isAsyncHostCommand);
}

// ─── Arg parsing helpers ──────────────────────────────────────────────────────

// ─── run-with-timeout (#2351) ─────────────────────────────────────────────────
// Portable, coreutils-independent wall-clock cap for a spawned command. Replaces
// the GNU-only `timeout <n> …` calls that were hardcoded across gsd
// workflow/agent files: stock macOS ships neither `timeout` nor `gtimeout`, so
// those calls exited 127 ("command not found") and a passing build/test was
// misreported as a FAILURE. The resolution lives here ONCE — every call site
// invokes `gsd_exec run-with-timeout <secs> [--] <cmd> [args…]` instead of
// hand-rolling a `command -v timeout` probe per file.
//
// Exit-code contract (kept identical to GNU `timeout` so the existing per-site
// dispatch — `-eq 124` for timeout, `-eq 0` for pass, non-zero for fail — is
// unchanged):
//   • command exits normally       → exit with the command's own code
//   • wall-clock budget exceeded    → exit 124
//   • command killed by a signal    → exit 128+signum
//   • command not found / not exec  → exit 127 / 126 (spawn ENOENT / EACCES)
//   • bad wrapper args              → exit 2 (usage — a workflow-authoring bug)
//   • <secs> == 0                   → run with NO timer (matches `timeout 0`)
//   • blank / negative / NaN <secs> → exit 2 (usage — fails SAFE, never unbounded)
//
// The wrapped command's argv is OPAQUE: this executes BEFORE gsd-tools' own
// global-flag parsing (see main()), so a wrapped `--raw`/`--cwd`/`--pick` passes
// through verbatim rather than being consumed by this dispatcher. stdio is
// inherited so shell pipes (`echo x | gsd_exec run-with-timeout …`) and redirects
// keep working. No shell is spawned (argv array) — no injection surface beyond
// the old `timeout … bash -c "$CMD"`.
function runWithTimeout(argv) {
  const { spawn, spawnSync } = require('node:child_process');
  const os = require('node:os');

  const USAGE = 'Usage: gsd_exec run-with-timeout <seconds> [--] <command> [args...]';
  const usageError = (msg) => new ExitError(2, `run-with-timeout: ${msg}\n${USAGE}`);

  const rawSecs = argv[0];
  if (rawSecs === undefined) throw usageError('missing <seconds>');
  // Accept a bare number or a GNU-style trailing `s` unit (the only unit callers
  // use). A blank/whitespace value is a USAGE ERROR — never a silent "no timer",
  // which would drop the wall-clock bound if a config value ever resolved to "".
  const secsText = String(rawSecs).trim().replace(/s$/, '');
  const secs = Number(secsText);
  if (secsText === '' || !Number.isFinite(secs) || secs < 0) {
    throw usageError(`invalid <seconds>: ${rawSecs}`);
  }

  let i = 1;
  if (argv[i] === '--') i += 1; // optional POSIX end-of-options separator
  const cmd = argv[i];
  if (cmd === undefined) throw usageError('missing <command>');
  const cmdArgs = argv.slice(i + 1);

  const isWin = process.platform === 'win32';
  // Detached (own process group) on POSIX so a timeout can reap the WHOLE tree —
  // a bare child.kill() misses grandchildren (e.g. a test runner's workers).
  // Windows has no POSIX process groups and process.kill(-pid) is unsupported
  // there, so EVERY killTree attempt on Windows tree-kills via
  // `taskkill /PID <pid> /T /F` while the root is alive (see killTree) — by the
  // time the direct child exits, its descendants are already orphaned.
  const detached = !isWin && secs > 0;
  const spawnFailureCode = (err) =>
    (err && err.code === 'ENOENT' ? 127 : err && err.code === 'EACCES' ? 126 : 125);
  // #2667: on Windows, a `.cmd`/`.bat`/`.exe` command cannot be spawned directly
  // — Node's CVE-2024-27980 hardening (April 2024, all active lines incl. 22.x)
  // throws EINVAL when child_process.spawn is given a `.cmd`/`.bat` without a
  // shell, so e.g. `run-with-timeout 120 -- node_modules/.bin/fallow.cmd` silently
  // produced empty stdout + exit 125 and the fallow pre-pass no-op'd.
  //
  // We do NOT use `shell: true` for this: with `shell:true`, Node space-joins the
  // unescaped cmdArgs into a cmd.exe command string (DEP0190) — that would re-open
  // a shell-injection surface and violate the recorded no-shell-for-argv-array
  // contract (DEFECT.UNBOUNDED-SUBPROCESS, CONTEXT.md:772). Instead we spawn
  // `cmd.exe /c <cmd> <args>` with an explicit argv ARRAY, which is what Node's
  // own exec does internally and keeps every arg a discrete, un-interpolated
  // token. The gate is NARROW: it fires ONLY for the Windows shim extensions,
  // never for the `bash -c` callers (command is `bash`, no such suffix), so the 7
  // bash callers keep their array-only argv on every platform. POSIX untouched.
  // NOTE: .exe is INTENTIONALLY excluded — real PE executables (node.exe, etc.)
  // spawn fine directly and mediating them through cmd.exe /c breaks the timeout
  // cap's process-group kill (the wrapped child escapes reap → exit 124 never
  // fires) and risks cmd.exe mis-parsing an arg like `-e "setTimeout(()=>{})"`.
  // Only .cmd/.bat are the CVE-2024-27980 EINVAL cases that require mediation.
  // #4797: the mediation is NOT hand-rolled here — the private `/d /s /c <cmd>
  // ...args` copy broke on any shim path containing a space (Node quotes the
  // argv token; `/s` strips the FIRST and LAST quote of the /c string, so
  // cmd.exe took the pre-space fragment as the program). projectSpawnInvocation
  // (the declared single owner, #3411/#3617) wraps the WHOLE command line in
  // one extra quote pair with windowsVerbatimArguments — the shape that
  // survives spaces. One behavior delta, accepted: the seam DECLINES mediation
  // when the target or an arg carries CR/LF (the old block mediated anyway) —
  // the unmediated spawn of a .cmd then fails EINVAL, loud, at the catch below.
  const winShim = isWin && /\.(cmd|bat)$/i.test(path.basename(cmd));
  let spawnCmd = cmd;
  let spawnArgs = cmdArgs;
  let spawnOpts;
  if (winShim) {
    const { projectSpawnInvocation } = require('./lib/shell-command-projection.cjs');
    const inv = projectSpawnInvocation(cmd, cmdArgs);
    spawnCmd = inv.command;
    spawnArgs = inv.args;
    if (inv.windowsVerbatimArguments) spawnOpts = { windowsVerbatimArguments: true };
  }
  // Node's setTimeout delay is a 32-bit signed ms int; a larger value silently
  // clamps to 1ms → a spurious immediate timeout. Cap the budget (~24.8 days).
  const timerMs = Math.min(Math.round(secs * 1000), 2 ** 31 - 1);

  // Resolve with the numeric exit code — never process.exit() (banned by
  // n/no-process-exit). main() returns this code and runMain() maps it to
  // process.exitCode, so stdout/stderr flush and cleanup hooks still fire.
  return new Promise((resolve) => {
    let child;
    try {
      // #2667: on win32 `.cmd`/`.bat` shims, spawn cmd.exe with an explicit
      // argv ARRAY rather than the shim directly — preserves the array-only,
      // no-shell-string argv contract. #4797: the exact argv shape (quote
      // wrapping, verbatim arguments) is projected by projectSpawnInvocation —
      // see the block above. `detached` is always false on win32, so it never
      // co-occurs with the cmd.exe mediation.
      child = spawn(spawnCmd, spawnArgs, { stdio: 'inherit', detached, ...spawnOpts });
    } catch (err) {
      process.stderr.write(`run-with-timeout: ${cmd}: ${err && err.message ? err.message : 'failed to start'}\n`);
      resolve(spawnFailureCode(err));
      return;
    }

    const killTree = (signal) => {
      try {
        if (detached && child.pid) {
          try { process.kill(-child.pid, signal); return; } catch { /* group already gone */ }
        }
        if (isWin && child.pid) {
          // #4601: Windows has no POSIX process groups, so the tree kill rides
          // on `taskkill /T`, which walks the child's descendants the way
          // `process.kill(-pid)` reaches a POSIX group — this is what bounds
          // the wall clock when the direct child mediates (cmd.exe /c shim) or
          // spawns its own children. Deliberately NOT gated on the SIGKILL
          // stage: child.kill on Windows is TerminateProcess regardless of
          // signal, so by the time the direct child exits its descendants are
          // orphaned and no taskkill can reach them — the tree kill must ride
          // the FIRST attempt, while the root is still alive. /F is required:
          // without it taskkill posts WM_CLOSE, which a headless CLI never
          // pumps. Spawned as an argv array per the no-shell-for-argv-array
          // contract, and bounded — a non-zero/absent status means taskkill
          // lost a race with an exiting process, and we fall through to the
          // direct kill so the attempt is never weaker than before.
          const reap = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            encoding: 'utf8',
            timeout: 15000, // taskkill /T is sub-second in practice; bounded so a wedged taskkill can't hang the gate
          });
          if (reap.status === 0) return;
        }
        child.kill(signal);
      } catch { /* already exited */ }
    };

    let timedOut = false;
    let killTimer = null;
    // Backstop SIGKILL for a descendant that traps SIGTERM. The child keeps the
    // event loop alive until this fires, so it stays ref'd (not unref'd).
    const armEscalation = () => {
      if (!killTimer) killTimer = setTimeout(() => killTree('SIGKILL'), 3000);
    };

    const timer = secs > 0
      ? setTimeout(() => { timedOut = true; killTree('SIGTERM'); armEscalation(); }, timerMs)
      : null;

    // Forward an interrupt to the child tree rather than dying and orphaning it
    // (GNU `timeout` forwards received signals). Without this, SIGINT/SIGTERM to
    // the wrapper — Ctrl-C, CI cancellation — would leave the detached child
    // running unbounded with no supervisor left to enforce the cap.
    const onSignal = (sig) => { killTree(sig); armEscalation(); };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    const finish = (exitCode) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      resolve(exitCode);
    };

    child.on('error', (err) => {
      process.stderr.write(`run-with-timeout: ${cmd}: ${err && err.message ? err.message : 'failed to start'}\n`);
      finish(spawnFailureCode(err));
    });

    child.on('exit', (code, signal) => {
      if (timedOut) {
        // The direct child exited on our SIGTERM, but a SIGTERM-trapping descendant
        // may still hold the inherited stdio — orphaning it would hang a captured
        // or piped gate. Reap the whole group SYNCHRONOUSLY here; the escalation
        // timer can't fire once we resolve and the loop drains.
        killTree('SIGKILL');
        finish(124); // matches GNU `timeout`
        return;
      }
      if (signal) {
        const num = os.constants.signals[signal] || 0;
        finish(num ? 128 + num : 1); // bash's 128+signum convention
        return;
      }
      finish(code == null ? 1 : code);
    });
  });
}

// ─── CLI Router ───────────────────────────────────────────────────────────────

// Top-level usage string — emitted by `gsd-tools` (no args) and by
// `gsd-tools --help` / any `--help` request below.
// CR feedback: the command list must enumerate every top-level command
// supported by the dispatcher so `--help` is actually useful for
// discovery; previously it was a partial subset that didn't include
// phase / roadmap / milestone / progress / etc.
//
// Module-scoped (not function-local) so it can be exported and compared
// against HOST_COMMAND_ROUTERS in a parity test (DEFECT.GENERATIVE-FIX) —
// this string and HOST_COMMAND_ROUTERS/SKIP_ROOT_RESOLUTION are three
// independently hand-maintained sites and nothing previously caught them
// drifting apart when a query command was added to only one or two.
const TOP_LEVEL_USAGE = 'Usage: gsd-tools <command> [args] [--raw] [--pick <field>] [--cwd <path>] [--project-dir <path>] [--ws <name>] [--run <id>] [--json-errors] [--exit-contract=<v>]\n' +
  'The config-ensure-section, config-set-model-profile and migrate-config commands reject --pick and --default.\n' +
  'Commands: agent, agent-skills, assumption-delta, audit-open, audit-uat, check, check-commit, commit, commit-docs-guard, commit-to-subrepo, pr-subrepo, project-context, ' +
  'config-ensure-section, config-get, config-new-project, config-path, config-save-defaults, config-set, migrate-config, normalize-test-command, resolve-package-manager, ' +
  'context-predicates, current-timestamp, detect-custom-files, docs-init, drift-guard, effort, extract-messages, find-phase, ' +
  'from-gsd2, frontmatter, gap-analysis, generate-claude-md, generate-claude-profile, ' +
  'generate-dev-preferences, generate-slug, graphify, history-digest, ingest-docs, init, intel, lane-evidence-clear, lane-evidence-persist, lane-evidence-read, ' +
  'capability, classify-confidence, git, learnings, list-seeds, list-todos, loop, milestone, package-legitimacy, phase, phase-plan-index, phases, planning, profile-questionnaire, ' +
  'profile-sample, progress, project-instruction-file, prompt-budget, quick-batch, quick-tasks-append, quick-tasks-log, quick-tasks-migrate, quick-tasks-task-json, requirements, research-plan, research-store, resolve-granularity, resolve-model, restore-custom-files, roadmap, run, runtime-identity, scaffold, smart-entry, state, ' +
  'config-set-model-profile, dispatch-capacity, dispatch-isolation, dispatch-should-flatten, inspect-dispatch-isolation, record-dispatch-isolation, estimate-calibrate, estimate-calibration, estimate-check, resolve-agent, resolve-dispatch-type, ' +
  'resolve-execution, review, review-lane, review-scope, select-revert-commits, skill-manifest, skills-root, skills-sync, stamp-codebase-map, state-snapshot, stats, summary-extract, teams-status, todo, uat, update-context, verification, websearch, windows, ' +
  'task, template, user-story, validate, verify, verify-path-exists, verify-summary, eval, workstream, worktree\n\n' +
  'Global flags:\n' +
  '  --raw              Emit raw output without post-processing\n' +
  '  --pick <field>     Extract a single field from JSON output (dot/bracket notation)\n' +
  '  --cwd <path>       Override working directory for project-root resolution\n' +
  '  --project-dir <path>  Explicit project root; skips the ancestor walk-up entirely (must already contain .planning/)\n' +
  '  --ws <name>        Override active workstream (or set GSD_WORKSTREAM)\n' +
  '  --run <id>         Act on the workstream of a run, and replace @run:<key> in the arguments with its values\n' +
  '  --json-errors      Emit structured JSON error objects on stderr (or set GSD_JSON_ERRORS=1)\n' +
  '  --exit-contract=<v>  Exit-code contract version: v1 (default) or v2 (or set GSD_EXIT_CONTRACT)\n\n' +
  'For command-specific argument requirements, invoke the command without args ' +
  '(e.g. `gsd-tools phase add`) — the resulting error lists what is required.\n\n' +
  'The verbs that run a command of the caller, or that install executable code, run only through `gsd_exec`; see `gsd_exec --help`.';

/**
 * #7877 (ADR-7874 D3): takes `--run <id>` out of the arguments of a verb. For the family `run` the id is returned
 * as `own`: its verbs report a missing record themselves, and take no `@run:` in their arguments.
 */
function takeRunFlag(args) {
  let verbAt = 0;
  while (verbAt < args.length && (args[verbAt] === 'query' || isFlagToken(args[verbAt]))) {
    verbAt += GLOBAL_FLAGS.valueFlags.includes(args[verbAt].slice(2)) && isFlagToken(args[verbAt]) ? 2 : 1;
  }
  const family = String(args[verbAt]).split('.')[0] === 'run';
  const rest = [];
  let id = null;
  for (let i = 0; i < args.length; i++) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7877: a global flag, declared in GLOBAL_FLAGS (src/cli-surface.cts)
    const eq = args[i].startsWith('--run=');
    // eslint-disable-next-line local/named-args-spec-from-registry -- #7877: the same flag
    if (args[i] !== '--run' && !eq) {
      rest.push(args[i]);
      // The value of `run set --value` is the user's own text.
      // eslint-disable-next-line local/named-args-spec-from-registry -- #7877: declared as verbatim in src/cli-surface.cts
      if (family && args[i] === '--value' && i + 1 < args.length) rest.push(args[++i]);
      continue;
    }
    const value = eq ? args[i].slice('--run='.length) : args[++i];
    if (!value || value.startsWith('--')) error('Missing value for --run', ERROR_REASON.FLAG_NEEDS_VALUE);
    if (id !== null) error('--run is given more than one time', ERROR_REASON.FLAG_CONFLICT);
    id = value;
  }
  return family ? { args: rest, id: null, own: id } : { args: rest, id, own: null };
}

// ─── Launchers (#7875, ADR-7874 D7) ───────────────────────────────────────────

// `run-with-timeout`, `check.predicate`, … as the words of a call.
const EXEC_VERBS = Object.keys(CLI_SURFACE)
  .filter((verb) => CLI_SURFACE[verb].launcher === 'gsd_exec')
  .map((verb) => verb.replace('.', ' '));

const EXEC_USAGE = 'Usage: gsd_exec <command> [args]\n' +
  'gsd_exec runs the verbs that run a command of the caller, or that install executable code. ' +
  'Claude Code asks for your permission for a gsd_exec call.\n' +
  `Commands: ${EXEC_VERBS.join(', ')}\n\n` +
  'It also runs each command of `gsd_run`, and then writes any path that the call names. ' +
  'Use `gsd_run` for those commands in usual work.';

/** The registry key of a resolved call: `family.sub` when that verb is declared, else the family. */
function launcherVerb(command, sub) {
  // The check router reads a dot in its gate name as a hyphen (`check prohibition.enforcement`).
  const name = command === 'check' && typeof sub === 'string' ? sub.replace(/\./g, '-') : sub;
  const two = `${command}.${name}`;
  return Object.hasOwn(CLI_SURFACE, two) ? two : command;
}

function shellWord(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

/**
 * The one refusal of a verb of `gsd_exec` that `gsd_run` got. It runs on the resolved verb, so each
 * spelling gets the same answer, and nothing has run yet. `args` are the words after the global flags.
 * `gsd_exec` runs each verb: it asks for permission, and a call that `gsd_run` refused runs there.
 */
function refuseWrongLauncher(launcher, args) {
  const verb = launcherVerb(args[0], args[1]);
  const spec = Object.hasOwn(CLI_SURFACE, verb) ? CLI_SURFACE[verb] : undefined;
  const owner = spec === undefined ? 'gsd_run' : spec.launcher;
  if (owner === launcher || launcher === 'gsd_exec') return;
  const { callAdvice } = loadLib('./lib/write-target.cjs');
  error(
    `\`${launcher}\` does not run \`${verb.split('.').join(' ')}\`. ${callAdvice('Keep', owner, callThrough(owner, verb, args))}`,
    ERROR_REASON.WRONG_LAUNCHER,
    undefined,
    2,
  );
}

/** The same call through another launcher, without the global flags. */
function callThrough(launcher, verb, args) {
  const words = verb.split('.');
  return [launcher, ...words, ...args.slice(words.length).map(shellWord)].join(' ');
}

/**
 * #7875 (ADR-7874 D7): `gsd_run` writes only to the places GSD needs. Starts the guard of this call and
 * checks each target that the caller names, before the handler runs. A usage error is the handler's own
 * answer. It comes from here only when the call also names a place that `gsd_run` refuses, because
 * the handler must not run then.
 */
function guardWrites(launcher, args, roots, ofRun) {
  const writeTarget = loadLib('./lib/write-target.cjs');
  const verb = launcherVerb(args[0], args[1]);
  writeTarget.setWriteGuard(launcher === 'gsd_run' ? { execCall: callThrough('gsd_exec', verb, args), roots } : null);
  const declared = Object.hasOwn(CLI_SURFACE, verb) ? CLI_SURFACE[verb].writeTargets : undefined;
  if (launcher !== 'gsd_run' || declared === undefined) return;
  // #7878: the place that a verb of a run makes itself has no fallback; a named place keeps its check.
  const targets = ofRun ? declared.map((spec) => (spec.madeByRun ? { ...spec, fallback: undefined } : spec)) : declared;
  const parsed = loadLib('./lib/command-arg-projection.cjs').parseNamedArgs(args, specFor(verb));
  if (parsed.ok) writeTarget.checkWriteTargets(targets, args, process.cwd());
  else if (!writeTarget.writeTargetsAllowed(targets, args, process.cwd())) {
    // A `worktree` verb answers its usage errors with exit 2 (docs/CLI-TOOLS.md).
    error(parsed.reason, parsed.exitReason, undefined, verb.startsWith('worktree.') ? 2 : undefined);
  }
}

/**
 * The words of `args` that name a verb this version does not have, or null (#7876): the call names one that
 * it has, or one that is refused on purpose, or it names no subcommand. An unknown family is named by the
 * unknown-command path.
 */
function missingVerbOf([family, sub, third]) {
  if (typeof sub !== 'string' || sub === '' || sub.startsWith('-')) return null;
  const verb = `${family}.${family === 'check' ? sub.replace(/\./g, '-') : sub}`;
  if (REFUSED_VERBS.includes(verb)) return null;
  if (!isCovered(verb)) return `${family} ${sub}`;
  // A subcommand with subcommands of its own (`capability trust`).
  if (typeof third !== 'string' || third === '' || third.startsWith('-') || isCovered(`${verb}.${third}`)) return null;
  return Object.keys(CLI_SURFACE).some((key) => key.startsWith(`${verb}.`)) ? `${family} ${sub} ${third}` : null;
}

/** States to `error()` the missing verb of this call. */
function noteMissingVerb(verb) {
  setMissingVerb(verb === null ? null : { verb, readVersion: installedVersion });
}

/** Ends what a call set for itself (the write guard, the missing verb), so that the calling process is as it was. */
function endWriteGuard() {
  setMissingVerb(null);
  if (loadedLibModules.has('./lib/write-target.cjs')) loadLib('./lib/write-target.cjs').setWriteGuard(null);
}

/** The version of this install, for a message about a verb that it does not have. */
const installedVersion = lazyFn('./lib/capability-loader.cjs', 'readHostVersion');

// Multi-repo guard: resolve project root for commands that read/write .planning/.
// Skip for pure-utility commands that don't touch .planning/ to avoid unnecessary
// filesystem traversal on every invocation.
// 'review-scope' is intentionally NOT in SKIP_ROOT_RESOLUTION (#4863): it needs the project root from a subdirectory.
// 'loop' and 'capability' are intentionally NOT in SKIP_ROOT_RESOLUTION.
// Both are registry/config queries that resolve activation via
// .planning/config.json; they need the project root (cwd) for correct
// `when` key resolution. If one is ever moved to SKIP_ROOT_RESOLUTION,
// move the other at the same time (keep them consistent).
//
// Module-scoped for the same reason as TOP_LEVEL_USAGE above — kept
// module-private and exposed to the dispatch-table/help-string/skip-list
// parity test only through the read-only skipsRootResolution() predicate
// below (never as the live Set itself; see that function's doc comment).
const SKIP_ROOT_RESOLUTION = new Set([
  'generate-slug', 'current-timestamp', 'verify-path-exists',
  // #3146: runtime-identity is a pure local read of baked package coordinates.
  // It is probed from whatever cwd a workflow happens to be in — including
  // outside any project — so it must never require a resolvable project root.
  'runtime-identity',
  // #5019: act on TMPDIR state keyed to the review path they are given; read no project state.
  'lane-evidence-clear', 'lane-evidence-persist', 'lane-evidence-read',
  // #2844: verify-summary was previously skipped, leaving relative file-claim
  // paths resolved against the raw process.cwd() — invoking from a subdirectory
  // manufactured "missing files" on an otherwise-correct SUMMARY. It now goes
  // through resolveProjectContext so claims resolve against the project root.
  'template', 'frontmatter', 'detect-custom-files',
  // #1854: restore-custom-files operates on a runtime config dir passed
  // explicitly via --config-dir; it never reads .planning/.
  'restore-custom-files',
  'worktree', 'prompt-budget',
  // #6043: project-context prints the resolved ProjectContext itself, so it
  // needs no cwd of its own; the dispatcher hands every router `ctx`.
  'project-context',
  // context-predicates is a pure repo-root CONTEXT.md read (like
  // prompt-budget); it never touches .planning/, so it needs no project
  // root resolution and must work from any cwd (including one with no
  // .planning/ directory at all).
  'context-predicates',
  'research-store', 'research-plan', 'package-legitimacy', 'classify-confidence',
  'user-story', // pure string validation — no .planning/ access needed
  // #1529: pure runtime→filename projection via getProjectInstructionFile; no
  // .planning/ access needed, and resolving project root would break workflow
  // invocations that run before .planning/ exists (new-project Step 1).
  'project-instruction-file',
  // #1579: eval.score is pure arithmetic (covered/total + infra weights); it
  // needs no .planning/ access, so skip the resolveProjectContext traversal.
  'eval',
]);

// Read-only accessor for SKIP_ROOT_RESOLUTION (DEFECT.MUTABLE-EXPORTED-SET,
// #2928 review). The Set above stays module-private and mutable internally
// (main() only ever calls .has() on it), but exporting the live Set directly
// would let any importer call .add()/.delete() on it — Object.freeze() does
// not lock Set.prototype.add/delete, so freezing the instance would not have
// closed this — and silently change dispatch behavior for every caller in the
// process. Export this predicate instead; it exposes membership without
// exposing a mutation surface.
function skipsRootResolution(command) {
  return SKIP_ROOT_RESOLUTION.has(command);
}

/**
 * Warn to stderr when git could not determine the worktree root (provenance
 * reason 'git_timed_out') rather than silently trusting a best-effort
 * fallback (#3050). Keyed on the resolved ProjectContext (#6043).
 *
 * @param {{ worktreeRoot: string, provenance: { reason: string } }} ctx
 * @param {(msg: string) => void} [writeWarning]
 */
function warnIfGitTimedOut(ctx, writeWarning = (msg) => process.stderr.write(msg)) {
  if (ctx.provenance.reason !== 'git_timed_out') return;
  writeWarning(
    'WARNING: could not determine the git worktree root (git timed out). ' +
    'Planning artifacts (STATE.md, ROADMAP.md, etc.) may be written to the ' +
    `wrong tree — proceeding with "${ctx.worktreeRoot}" as a best-effort fallback. ` +
    'Retry the command; if this persists, check for a stalled filesystem mount ' +
    'or a stale git index lock (.git/index.lock) in this worktree.\n'
  );
}

// ─── #5118: an out-of-set verification status thrown past a command ─────────
// ADR-5057 Phase 4 closed the verification-status vocabulary: a
// *-VERIFICATION.md whose frontmatter `status` is outside `passed |
// gaps_found | human_needed` is a hard error (verification.cjs's
// VerificationStatusError). A command that reads one report directly
// (`verification status`, `phase uat-passed`, `phase complete`) lets it throw;
// aggregates carry it in their own results and fail themselves. Either way
// the CLI fails through the owner's `failOnVerificationStatusError` — the
// error's own message and its own `.reason`; nothing here restates either.
function isVerificationStatusError(err) {
  return err instanceof verification.VerificationStatusError;
}

// #7517: a `.planning` lock that could not be taken is a refusal, not a crash: its own message, no stack. Every
// writer takes the lock inside a command, so it is translated here, once.
function isLockUnavailableError(err) {
  return err instanceof require('./lib/planning-workspace.cjs').LockUnavailableError;
}

// Returns the captured text, or a promise of it when `run` returned a promise.
function captureTranslatingVerificationStatus(run) {
  const translate = (err) => {
    if (isLockUnavailableError(err)) error(err.message, ERROR_REASON.LOCK_UNAVAILABLE);
    if (isVerificationStatusError(err)) verification.failOnVerificationStatusError(err);
    throw err;
  };
  let captured;
  try {
    captured = captureStdoutMaybeSync(run);
  } catch (err) {
    return translate(err);
  }
  return isThenable(captured) ? captured.then((text) => text, translate) : captured;
}

// Not an `async function` (#6333): it returns a promise only when the command
// it dispatched did, so a synchronous command finishes before it returns.
// `commandStartedAt` (#7521), in ms since the epoch: when this command started, for a command that must
// tell what was changed under it since. The entry points below give it; the moment of the call otherwise.
// `launcher` (#7875) is given by the entry file alone, never read from argv or the environment: gsd-exec.cjs
// passes `gsd_exec`, and each other caller (this file, runCli, runCliSync) is `gsd_run`.
function main(commandStartedAt = Date.now(), launcher = 'gsd_run') {
  let args = process.argv.slice(2);

  // #4863: a verb whose spec declares `passthroughAfter: '--'` (review-scope select, review-lane explicit-from-argv)
  // owns every token after a bare `--`: the user's own argv, which may hold `--json-errors` or `--exit-contract=...`.
  // Split it off BEFORE the two position-independent global-flag blocks below, for these verbs only.
  let passthrough = [];
  // #7948: the MCP command policy reads the tokens through the same functions of cli-surface.
  const ownedAt = ownedPassthroughAt(args);
  if (ownedAt !== -1) passthrough = args.splice(ownedAt);

  // These two global-flag blocks (--json-errors, --exit-contract) MUST run
  // BEFORE the run-with-timeout interception below. run-with-timeout treats
  // args[0] (post `query` stripping) as the sentinel and otherwise passes the
  // remaining argv straight to the wrapped child — it never reaches the
  // dispatcher's "Unknown command" fallback, but a global flag left in LEADING
  // position (e.g. `--exit-contract=v2 run-with-timeout ...`) would be spliced
  // out too late if these ran after, since neither block currently exists
  // below this point to consume it. Splicing here, before run-with-timeout's
  // own argv slicing, is what keeps both flags position-independent for every
  // command, run-with-timeout included. Do not move these back below the
  // run-with-timeout block (#confirmed regression: leading --exit-contract=v2
  // and leading --json-errors both broke run-with-timeout when these blocks
  // sat after it).

  // --json-errors / GSD_JSON_ERRORS=1: when active, error() emits structured
  // JSON ({ ok: false, reason: <ERROR_REASON code>, message }) to stderr
  // instead of "Error: <text>". Lets test suites assert on typed reason codes
  // per CONTRIBUTING.md "Prohibited: Raw Text Matching" (#2974).
  //
  // Detect early — before any flag parsing that can fire error() — so even
  // --cwd and workstream-resolution failures emit structured stderr (#3310).
  // The argv splice must happen here too, otherwise the dispatcher below sees
  // "--json-errors" as an unknown command. Default off — human operators keep
  // their plain-text diagnostic.
  // eslint-disable-next-line local/named-args-spec-from-registry -- global flags are parsed once in main() and declared in GLOBAL_FLAGS (src/cli-surface.cts)
  const jsonErrorsIdx = args.indexOf('--json-errors');
  if (jsonErrorsIdx !== -1) {
    setJsonErrorMode(true);
    args.splice(jsonErrorsIdx, 1);
  } else if (process.env.GSD_JSON_ERRORS === '1') {
    setJsonErrorMode(true);
  }

  // --exit-contract=<v> / GSD_EXIT_CONTRACT: resolve FIRST, before the splice
  // below, so an invalid value (e.g. `v3`, or an empty `--exit-contract=`)
  // is caught EARLY — matching the --json-errors block's own "detect early,
  // before any flag parsing that can fire error()" rationale above. The catch
  // below turns the rejection into a usage error (v1 pinned so error() can
  // project its exit code); nothing escapes as an uncaught throw. This also
  // memoizes the resolved version into the shared contract-version cell so a
  // later terminateNow()/runMain() call projects against it correctly.
  //
  // The argv splice must happen here too, otherwise the dispatcher below sees
  // "--exit-contract=<v>" as an unknown command when the flag is given in
  // LEADING position (argv[0] is what the dispatcher treats as the command
  // name). Splice EVERY occurrence, not just the first — findExitContractFlag
  // only consults the first match, so a stray second token would otherwise
  // survive into the dispatcher and reproduce the same "Unknown command".
  try {
    resolveContractVersion({ argv: ['', ''].concat(args), env: process.env });
  } catch (e) {
    // An unrecognized --exit-contract / GSD_EXIT_CONTRACT value is a usage error, not a crash. Pin the default contract
    // first: error() projects its exit code through the contract version, which would throw the same rejection again.
    resolveContractVersion({ argv: ['', ''], env: {} });
    error(String(e && e.message).replace(/^resolveContractVersion: /, ''), ERROR_REASON.USAGE);
  }
  for (let i = args.length - 1; i >= 0; i--) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- global flags are parsed once in main() and declared in GLOBAL_FLAGS (src/cli-surface.cts)
    if (typeof args[i] === 'string' && args[i].startsWith('--exit-contract=')) {
      args.splice(i, 1);
    }
  }

  // #4863: --json-errors and --exit-contract (above) stay position-independent, so they are read from the whole
  // argv; every other global flag is read only before a bare `--`, and the tokens after it belong to the verb.
  const ddIdx = args.indexOf('--');
  if (passthrough.length === 0 && ddIdx !== -1) passthrough = args.splice(ddIdx);

  // #2351: run-with-timeout bounds a spawned command's wall clock portably
  // (coreutils-independent). It MUST intercept HERE, before the remaining
  // flag parsing below — the wrapped command's argv is opaque and may itself
  // contain --raw / --cwd / --pick that this dispatcher would otherwise
  // consume. (--json-errors / --exit-contract are handled above this block,
  // not below, precisely so they keep working with run-with-timeout.)
  {
    let rwt = args;
    if (rwt[0] === 'query') rwt = rwt.slice(1);
    if (rwt[0] === 'run-with-timeout') {
      // runCli and runCliSync are gsd_run, so no in-process call gets past this line.
      refuseWrongLauncher(launcher, rwt.concat(passthrough));
      // Return the child's exit code; runMain() maps it to process.exitCode.
      return runWithTimeout(rwt.slice(1).concat(passthrough));
    }
  }

  // Optional cwd override for sandboxed subagents running outside project root.
  let cwd = process.cwd();
  const cwdRead = readGlobalValue(args, 'cwd');
  if (cwdRead) {
    if (cwdRead.value === null) error('Missing value for --cwd', ERROR_REASON.USAGE);
    args.splice(cwdRead.at, cwdRead.count);
    cwd = path.resolve(cwdRead.value);
  }

  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    error(`Invalid --cwd: ${cwd}`, ERROR_REASON.USAGE);
  }

  // #3881: --project-dir <path> is a documented (docs/CONFIGURATION.md,
  // "Project-Root Resolution in Multi-Repo Workspaces") explicit override of
  // the project root. It is idempotent under resolveProjectContext's ancestor
  // walk-up — i.e. it short-circuits the walk-up rather than seeding it —
  // so it MUST be validated and applied here, before resolveProjectContext ever
  // runs, and its result must skip that call entirely below. A relative
  // value resolves against process.cwd(), matching --cwd's own resolution.
  let projectDirExplicit = false;
  const projectDirRead = readGlobalValue(args, 'project-dir');
  let projectDirValue;
  if (projectDirRead) {
    if (projectDirRead.value === null) error('Missing value for --project-dir', ERROR_REASON.USAGE);
    args.splice(projectDirRead.at, projectDirRead.count);
    projectDirValue = projectDirRead.value;
  }
  if (projectDirValue !== undefined) {
    const resolvedProjectDir = path.resolve(projectDirValue);
    if (!fs.existsSync(resolvedProjectDir) || !fs.statSync(resolvedProjectDir).isDirectory()) {
      error(`Invalid --project-dir: ${resolvedProjectDir} (path does not exist or is not a directory)`, ERROR_REASON.USAGE);
    }
    const resolvedProjectDirPlanning = path.join(resolvedProjectDir, '.planning');
    if (!fs.existsSync(resolvedProjectDirPlanning) || !fs.statSync(resolvedProjectDirPlanning).isDirectory()) {
      error(`Invalid --project-dir: ${resolvedProjectDir} (no .planning/ directory found — --project-dir must name the project root itself, not an ancestor to walk up from)`, ERROR_REASON.USAGE);
    }
    cwd = resolvedProjectDir;
    projectDirExplicit = true;
  }
  // #6043 (ADR-4908): the project context is resolved ONCE, here, and every
  // root a command needs comes from it. `--project-dir` replaces the start
  // directory for every rule (explicit validated above).
  //
  // #4906/#4465: `invokingCwd` stays the raw pre-resolution cwd — a command
  // whose own git operation must run against the INVOKING worktree's HEAD
  // (routeSelectRevertCommits) needs a path inside that worktree, never a
  // project root (tests/undo-commit-selection-4465.test.cjs).
  const invokingDir = cwd;
  const ctx = resolveProjectContext(cwd, { explicit: projectDirExplicit ? cwd : null });
  warnIfGitTimedOut(ctx);
  // #4894/#6820: verification takes `ctx` itself (`ctx.provenance.source` is
  // `explicit` under `--project-dir`), so there is no module global to set or leak.
  warnOnCliSkew(ctx);

  // Optional workstream override for parallel milestone work.
  // Priority: --ws flag > GSD_WORKSTREAM env var > session/shared pointer > null.
  let workstreamContext = null;
  const readWorkstream = (argv, getStored) => {
    try {
      // #6898: the workstream store takes the resolved context, so the pointer is read from the project root from any subdirectory.
      workstreamContext = resolveActiveWorkstream(ctx, argv, process.env, { getStored });
      // Set env var so all modules (planningDir, planningPaths) auto-resolve workstream paths.
      applyResolvedWorkstreamEnv(workstreamContext, process.env);
    } catch (err) {
      if (err instanceof ExitError) throw err; // a refused session pointer has its message on stderr
      error(err.message || String(err));
    }
  };
  // #7877: before --ws, so that `--run` never reaches a handler's own parser.
  const runFlag = takeRunFlag(args);
  args = runFlag.args;
  // #7948: the MCP server marks each command that it starts, and MCP takes no --run. No record is read for such a call.
  if ((runFlag.id !== null || runFlag.own !== null) && process.env[require('./lib/config-file-read.cjs').MCP_CALL_ENV]) {
    error('--run is not available from MCP.', ERROR_REASON.USAGE);
  }
  // --ws and GSD_WORKSTREAM are taken here. The stored pointer is read below, when the command goes on (#7975).
  readWorkstream(args, () => null);
  args = workstreamContext.args;

  // #7877: the record of the run gives the workstream. The environment and the stored pointer are not read.
  let loadedRun = null;
  if (runFlag.id !== null) {
    const found = readRun(ctx, runFlag.id);
    if (!found.ok) error(found.message, found.reason);
    loadedRun = found.value;
    const ws = loadedRun.record.workstream;
    if (workstreamContext.source === 'cli' && workstreamContext.ws !== ws) {
      error(`--ws "${workstreamContext.ws}" is not the workstream of the run ${runFlag.id}`, ERROR_REASON.FLAG_CONFLICT);
    }
    if (ws === null) delete process.env.GSD_WORKSTREAM;
    else process.env.GSD_WORKSTREAM = ws;
    workstreamContext = { ...workstreamContext, ws, source: 'run', run: loadedRun, runId: runFlag.id };
  }

  // Every --raw is global and idempotent. The tail after `--` was split off above, so it is not read.
  let raw = false;
  for (let i = args.length - 1; i >= 0; i--) {
    // eslint-disable-next-line local/named-args-spec-from-registry -- global flags are parsed once in main() and declared in GLOBAL_FLAGS (src/cli-surface.cts)
    if (args[i] === '--raw') {
      args.splice(i, 1);
      raw = true;
    }
  }

  // Closed mutation verbs do not consume output selectors or config-get defaults.
  // Refuse them before global value extraction can hide an unsupported flag.
  // eslint-disable-next-line local/named-args-spec-from-registry -- main preserves global flags declared by GLOBAL_FLAGS before extraction; rejection policy comes from CLI_SURFACE (#5286)
  const originalGlobalValueFlags = GLOBAL_FLAGS.valueFlags.filter((flag) => args.includes(`--${flag}`));
  function rejectConfigMutationValueFlags(verb) {
    const rejected = CLI_SURFACE[verb]?.rejectedGlobalFlags ?? [];
    const flag = rejected.find((name) => originalGlobalValueFlags.includes(name));
    if (flag) error(`Unknown flag for ${verb}: --${flag}`, ERROR_REASON.USAGE);
  }
  const restrictedGlobalNames = new Set(Object.values(CLI_SURFACE).flatMap((spec) => spec.rejectedGlobalFlags ?? []));
  let prefixEnd = 0;
  while (typeof args[prefixEnd] === 'string' && isFlagToken(args[prefixEnd]) && restrictedGlobalNames.has(args[prefixEnd].slice(2))) prefixEnd += 2;
  rejectConfigMutationValueFlags(args[prefixEnd] === 'query' ? args[prefixEnd + 1] : args[prefixEnd]);

  // --pick <name>: extract a single field from JSON output (replaces jq dependency).
  // Supports dot-notation (e.g., --pick workflow.research) and bracket notation
  // for arrays (e.g., --pick directories[-1]).
  const pickRead = readGlobalValue(args, 'pick');
  let pickField = null;
  if (pickRead) {
    if (pickRead.value === null) error('Missing value for --pick', ERROR_REASON.USAGE);
    pickField = pickRead.value;
    args.splice(pickRead.at, pickRead.count);
  }

  // --default <value>: for config-get, return this value instead of erroring
  // when the key is absent. Allows workflows to express optional config reads
  // without defensive `2>/dev/null || true` boilerplate (#1893).
  // #5933: refuse a missing or `--`-led value BEFORE the splice, in the shape
  // --pick/--cwd/--project-dir use (those also refuse an empty value; here an
  // explicit empty stays valid because `--default ""` is the workflow form).
  // This parser is shared by every verb and runs before command routing, so a
  // swallowed flag would otherwise reach a writing command as ordinary data.
  const defaultRead = readGlobalValue(args, 'default');
  let defaultValue = undefined;
  if (defaultRead) {
    if (defaultRead.value === null) error('Missing value for --default', ERROR_REASON.USAGE);
    defaultValue = defaultRead.value;
    args.splice(defaultRead.at, defaultRead.count);
  }

  let command = args[0];

  // Accept `query` as a meta-prefix for canonical dotted/spaced commands.
  // Workflows may call `node gsd-tools.cjs query <command>` directly.
  if (command === 'query') {
    args.shift();
    command = args[0];
  }

  // #3243: accept dotted canonical form (e.g. `state.update`) as well as the
  // spaced form (`state update`). Some workflow callers pass the dotted
  // canonical form directly; this normalization keeps both forms valid.
  //
  // Split on the FIRST dot only — `check.decision-coverage-plan` becomes
  // command='check', args=['check','decision-coverage-plan',...rest].
  // Guard: head and rest must both be non-empty (rejects leading-dot args like
  // ".hidden" and bare-dot ".").
  const originalCommand = command; // preserved for "Unknown command" suggestion
  // #7948: `verify summary` is a declared alias of the one-word verb `verify-summary`.
  args = canonicalVerbWords(splitDottedCommand(args));
  command = args[0];

  // A global value flag may precede the verb. Its original presence survives
  // extraction so a dash-led value cannot be swallowed before route validation.
  rejectConfigMutationValueFlags(command);

  const usage = launcher === 'gsd_exec' ? EXEC_USAGE : TOP_LEVEL_USAGE;
  if (!command) {
    error(usage);
  }

  // #3019: a `--help` / `-h` flag in argv must render the top-level usage
  // and exit 0 — not error out with "Unknown flag". The previous shape
  // erred on agent-hallucinated flags, but it also blocked humans from
  // discovering the command surface via subcommand help requests routed
  // through this dispatcher. Rendering top-level usage on --help is strictly
  // better UX than the old short-circuit that printed unrelated usage text.
  const HELP_FLAGS = new Set(GLOBAL_FLAGS.helpTokens);
  if (args.some((a) => HELP_FLAGS.has(a))) {
    process.stdout.write(usage + '\n');
    return;
  }

  // Reject version flags. AI agents sometimes hallucinate --version on tool
  // invocations; silently ignoring it can cause destructive operations to
  // proceed unchecked. (Help flags are handled above.)
  const NEVER_VALID_FLAGS = new Set(GLOBAL_FLAGS.rejectedTokens);
  for (const arg of args) {
    if (NEVER_VALID_FLAGS.has(arg)) {
      error(`Unknown flag: ${arg}\ngsd-tools does not accept version flags. Run "gsd-tools" with no arguments for usage.`, ERROR_REASON.USAGE);
    }
  }

  // The stored pointer (#7975: after the help and version checks, on the arguments that those checks see).
  // #3579 root-cause fix: this bootstrap resolution only decides whether to populate GSD_WORKSTREAM env for
  // downstream routing — it is a check, not the consuming read. Using the mutating getActiveWorkstream here
  // self-healed (cleared) a present-but-unresolvable pointer BEFORE the dispatched command's own
  // resolution/diagnostic ran, so a second read in the same process saw already-cleared state and fell
  // through to a fallback marker it should never have inherited. peek shares the identical resolution logic
  // and only differs by never calling adapter.clear().
  if (workstreamContext.source === 'none' && command !== 'runtime-identity') readWorkstream([], peekActiveWorkstream);

  // #6088: no handler sees a flag its verb accepts and ignores. The tail after `--` is literal, so it comes later.
  args = withoutIgnoredFlags(args);

  // #4863: the verb's own parser sees `--` and its tail unchanged; no global-flag scan runs after this.
  args.push(...passthrough);

  // #7877: one pass over the typed arguments, before anything reads a path out of them.
  if (loadedRun !== null) {
    const replaced = substituteRunRefs(ctx, loadedRun, args);
    if (!replaced.ok) error(replaced.message, replaced.reason);
    args = replaced.value;
  }

  // #7875: before any dispatch, so a refused verb runs nothing.
  refuseWrongLauncher(launcher, args);

  // #3881: an explicit --project-dir already IS the resolved project root
  // (validated above); the resolver reports it as `explicit` without a walk.
  if (!SKIP_ROOT_RESOLUTION.has(command)) {
    cwd = ctx.projectRoot;
  }

  guardWrites(launcher, args, { project: ctx.projectRoot, cwd, invoking: invokingDir, worktree: ctx.worktreeRoot }, loadedRun !== null);
  noteMissingVerb(missingVerbOf(args));

  // When --pick is active, capture stdout and extract the requested field.
  // ADR-3473 §8.4 (#3365, #3358): an absent field or non-JSON command output
  // is a failure ("I could not answer"), never a demotion to an empty answer
  // at exit 0. `resolveAtFileOutput` MUST run before JSON.parse — @file:
  // payloads (io.cjs output() writes these for JSON > 50KB) are not
  // themselves JSON text, so resolving late would make every large result a
  // false "output was not JSON" (negative space N8).
  const commandContext = runFlag.own === null ? workstreamContext : { ...workstreamContext, runId: runFlag.own };
  const runIt = () => runCommand(command, args, cwd, raw, defaultValue, originalCommand, commandContext, invokingDir, ctx, commandStartedAt);

  if (pickField) {
    return afterMaybe(captureTranslatingVerificationStatus(runIt), (captured) => {
      const resolved = resolveAtFileOutput(captured);
      let obj;
      try {
        obj = JSON.parse(resolved);
      } catch {
        error(`--pick ${formatDiagnosticToken(pickField)}: command output was not JSON`, ERROR_REASON.PICK_OUTPUT_NOT_JSON);
        return;
      }
      const { found, value } = extractField(obj, pickField);
      if (!found) {
        const rootDescription = isPlainRecord(obj)
          ? `available top-level keys: ${Object.keys(obj).map(formatKeyForDiagnosticList).join(', ') || '(none)'}`
          : `the command's output is a JSON ${describeJsonRootType(obj)}, not an object with that field`;
        error(`--pick ${formatDiagnosticToken(pickField)}: field not found; ${rootDescription}`, ERROR_REASON.PICK_FIELD_ABSENT);
        return;
      }
      // N1/N2: `null` and `''` are answers, not failures — an absent field
      // above already exited non-zero, so reaching here means the field EXISTS
      // and this is its real value (including `0` and `false`, #3365).
      const result = formatPickedValue(value);
      writeStdout(result);
    });
  }

  // Intercept stdout to transparently resolve @file: references (#1891).
  // io.cjs output() writes @file:<path> when JSON > 50KB. The --pick path
  // already resolves this, but the normal path wrote @file: to stdout, forcing
  // every workflow to have a bash-specific `if [[ "$INIT" == @file:* ]]` check
  // that breaks on PowerShell and other non-bash shells.
  return afterMaybe(captureTranslatingVerificationStatus(runIt), (captured) => {
    writeStdout(resolveAtFileOutput(captured));
  });
}

// A reader that closed the pipe (`| head -1`) has what it wanted: end quietly, as command line tools do.
function writeStdout(text) {
  try {
    writeAllSync(1, text);
  } catch (err) {
    if (err.code !== 'EPIPE') throw err;
  }
}

// captureStdoutSyncWrites and resolveAtFileOutput moved to src/io.cts
// (gsd-core/bin/lib/io.cjs) — the ONE shared pair (#5105 S9, review finding
// 7), also used by uat.cts's cmdUatCompleteSession.

// A plain object root/intermediate value — everything else (null, an array,
// a number, a string, a boolean) is treated as non-object for NAMED-key
// lookup purposes (#3365 / #3358, ADR-3473 §8.4): only bracket notation may
// reach into an array.
function isPlainRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Describes the JSON root's shape for a --pick "field not found" message
// when the root is NOT a plain object (so listing "top-level keys" would be
// meaningless).
function describeJsonRootType(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

// A command's JSON output can be a USER-authored document (e.g. `frontmatter
// get`), so its top-level keys are untrusted the same way an argv token is.
// `formatDiagnosticToken` (io.cjs) is the shared escape (see its JSDoc for
// why `error()` cannot do this itself); this thin wrapper reuses that exact
// escaping but strips the surrounding quotes JSON.stringify adds, so a key
// list reads as "a, b, c" rather than the noisier "\"a\", \"b\", \"c\"" while
// a key containing \n/\r/\t/other C0 bytes still cannot forge a second
// stderr "Error:" line or span more than one line.
function formatKeyForDiagnosticList(key) {
  return formatDiagnosticToken(key).slice(1, -1);
}

/**
 * #6712: what `--pick` prints for the value it located. A plain object, or an array holding an object
 * or array, prints as compact JSON (what `jq -c` shows) instead of `[object Object]`; every other
 * value, including an array of scalars, keeps the String() coercion the contract has always used.
 */
function formatPickedValue(value) {
  if (value === null || value === undefined) return '';
  const structured = (v) => v !== null && typeof v === 'object';
  if (Array.isArray(value) ? value.some(structured) : structured(value)) return JSON.stringify(value);
  return String(value);
}

/**
 * Extract a field from an object using dot-notation and bracket syntax.
 * Supports: 'field', 'parent.child', 'arr[-1]', 'arr[0]'
 *
 * Returns a discriminated `{ found, value }` rather than a bare value so a
 * caller can distinguish "the field exists and is null/''/0/false" (an
 * ANSWER, exit 0) from "no such field" (an absence, exit non-zero) — #3365.
 * Reports NOT-FOUND for: a missing key; a dotted path that dies partway; an
 * array index out of range (after negative-index normalization); a bracket
 * applied to a non-array; and any key lookup against a non-object (null, a
 * number, a string, a boolean, or an array root).
 */
function extractField(obj, fieldPath) {
  const parts = fieldPath.split('.');
  let current = obj;
  for (const part of parts) {
    const bracketMatch = part.match(/^(.+?)\[(-?\d+)]$/);
    if (bracketMatch) {
      const key = bracketMatch[1];
      const index = parseInt(bracketMatch[2], 10);
      if (!isPlainRecord(current)) return { found: false, value: undefined };
      const arr = current[key];
      if (!Array.isArray(arr)) return { found: false, value: undefined };
      const resolvedIndex = index < 0 ? arr.length + index : index;
      if (resolvedIndex < 0 || resolvedIndex >= arr.length) return { found: false, value: undefined };
      current = arr[resolvedIndex];
    } else {
      if (!isPlainRecord(current)) return { found: false, value: undefined };
      if (!Object.prototype.hasOwnProperty.call(current, part)) return { found: false, value: undefined };
      current = current[part];
    }
  }
  return { found: true, value: current };
}

// Returns a promise only when the dispatched router did (#6333).
function runCommand(command, args, cwd, raw, defaultValue, originalCommand, workstreamContext = null, invokingCwd, ctx, commandStartedAt) {
  switch (command) {

    default: {
      // ADR-959: try capability-registry dispatch before emitting the unknown-command error.
      // An unmigrated command still hits its hardcoded `case` above — untouched.
      // A migrated command's `case` is removed at cutover, so it reaches here and
      // dispatchCapabilityCommand routes it to the capability's registered router.
      // commandFamilies now includes migrated capabilities (e.g. graphify → graphify-command-router.cjs);
      // this returns true when a registered capability owns the command, false otherwise.
      const viaCapability = dispatchCapabilityCommand({ command, args, cwd, raw, error, ctx });
      // A router its module declares asynchronous: main() waits for its promise.
      if (isThenable(viaCapability)) return viaCapability.then(() => undefined);
      if (viaCapability) break;

      // ADR-1244 Phase 5 (D7): if no first-party family owns the command, try an INSTALLED
      // THIRD-PARTY (overlay) capability — dispatched only if committed/consented and only by
      // require()-ing its router FROM the capability's install root (confined to that root).
      if (dispatchOverlayCapabilityCommand({ command, args, cwd, raw, error })) break;

      // ADR-2346 (epic #2345): host dispatch table — core, non-capability
      // commands (state, …) routed via their `route*Command` router instead of
      // a hardcoded `case` arm. Tried after capability/overlay dispatch and
      // before the unknown-command error.
      return afterMaybe(
        dispatchHostCommand({ command, args, cwd, raw, error, defaultValue, workstreamContext, invokingCwd, ctx, commandStartedAt }),
        (consumed) => {
          if (consumed) return;

          // #3243: if the caller passed a dotted form (e.g. "foo.bar"), the shim
          // above split it so `command` here is the head ("foo"). Use
          // originalCommand to reconstruct the original dotted form and suggest
          // the spaced equivalent — surfacing a useful diagnostic instead of just
          // "Unknown command: foo".
          const wasDotted =
            typeof originalCommand === 'string' &&
            originalCommand !== command &&
            originalCommand.includes('.');
          let suggestion = '';
          if (wasDotted) {
            const dotIdx = originalCommand.indexOf('.');
            const head = originalCommand.slice(0, dotIdx);
            const rest = originalCommand.slice(dotIdx + 1);
            suggestion = ` — did you mean: "${head} ${rest}"?`;
          }
          noteMissingVerb(originalCommand);
          error(
            printableArg(`Unknown command: ${command}${suggestion} (gsd-core ${installedVersion()})`),
            ERROR_REASON.SDK_UNKNOWN_COMMAND,
          );
        },
      );
    }
  }
  return undefined;
}

// ─── CLI entry point ──────────────────────────────────────────────────────────
if (require.main === module) {
  // The command of its own process started with it: that covers the time Node needs to load.
  const processStartedAt = Date.now() - process.uptime() * 1000;
  // #7875 (ADR-7874 D7): a folder of ordinary files can look like a bare repository whose config names a
  // program. No git child of a gsd_run process takes such a folder for a repository.
  const { withGitConfig } = require('./lib/read-only-git-env.cjs');
  Object.assign(process.env, withGitConfig(process.env, 'safe.bareRepository', 'explicit'));
  // git before 2.38 does not read that key. It does obey this one, which only makes `git status` slower.
  Object.assign(process.env, withGitConfig(process.env, 'core.fsmonitor', 'false'));
  runMain(() => main(processStartedAt));
}

/**
 * Run this CLI in-process (#6332, ADR-6315 item 14): the same `main` the
 * entry point above runs, behind the in-process seam. Resolves to
 * `{ exitCode, stdout, stderr }`, writes nothing to the real streams and
 * leaves process state as it found it. `argv` is what follows the script path.
 *
 * @param {{ argv?: readonly string[], cwd?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
function runCli(options = {}) {
  const { runInProcess } = require('./lib/in-process-cli.cjs');
  const calledAt = Date.now();
  return runInProcess(() => main(calledAt), { ...options, scriptPath: __filename }).finally(endWriteGuard);
}

/**
 * runCli for a command that finishes synchronously (#6333, ADR-6315 item 15):
 * returns `{ exitCode, stdout, stderr }` directly. A command whose router is
 * async (asyncHostCommandNames()) cannot be served this way: the call throws
 * an error with code `in_process_async_command` and the command's name as
 * `command`. Use runCli for those.
 *
 * @param {{ argv?: readonly string[], cwd?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function runCliSync(options = {}) {
  const { runInProcessSync } = require('./lib/in-process-cli.cjs');
  // A synchronous call cannot be entered twice (the seam refuses a nested one
  // as busy before main runs), so the flag is restored to what it was.
  const before = syncOnlyCall;
  const calledAt = Date.now();
  try {
    return runInProcessSync(() => {
      syncOnlyCall = true;
      return main(calledAt);
    }, { ...options, scriptPath: __filename, asyncRefusalKey: SYNC_REFUSED_KEY });
  } finally {
    syncOnlyCall = before;
    endWriteGuard();
  }
}

// ─── Exports (for tests) ──────────────────────────────────────────────────────
// ADR-959: export dispatchCapabilityCommand so tests can exercise it with
// synthetic registry + requireModule injections.
// ADR-1244 Phase 5: export dispatchOverlayCapabilityCommand + defaultRequireFromInstallRoot for
// the third-party overlay dispatch + install-root confinement tests.
/** Top-level host command names (fresh array each call). */
function hostCommandNames() {
  return Object.keys(HOST_COMMAND_ROUTERS);
}

module.exports = {
  formatPickedValue,
  // #7875: the body of both entry files; gsd-exec.cjs passes its launcher.
  main,
  runCli,
  runCliSync,
  asyncHostCommandNames,
  hostCommandNames,
  dispatchCapabilityCommand,
  dispatchOverlayCapabilityCommand,
  defaultRequireFromInstallRoot,
  dispatchHostCommand,
  HOST_COMMAND_ROUTERS,
  TOP_LEVEL_USAGE,
  skipsRootResolution,
  warnIfGitTimedOut,
  // #3275: exported for tests — the shared PATH+PATHEXT resolver behind
  // review-lane invoke's `deps.spawn` / `deps.hasBinary` seams.
  resolveSpawnBinary,
  // #3714 follow-up: exported for tests — the dispatch model-pin VALUE
  // policy (charset accept/render parity, max-length boundary, leading-char
  // anchor) is otherwise unreachable from outside the dispatchOverlayCapabilityCommand closure.
  resolveDispatchModelPin,
  MODEL_ID_CHARSET_RE,
  // The shared character-class body both MODEL_ID_CHARSET_RE and
  // MODEL_ID_SANITIZE_STRIP_RE are derived from — exported so a test can
  // assert its own expected charset literal EQUALS this value, making a
  // silent widening of the production body fail the test instead of only
  // the (unexported) regexes built from it.
  MODEL_ID_CHARSET_BODY,
  // Non-global companion of the internal g-flagged sanitize regex — see the
  // comment at its definition for why the g-flagged instance is never
  // exported.
  MODEL_ID_SANITIZE_STRIP_RE,
  MODEL_ID_MAX_LENGTH,
};

