'use strict';

/**
 * #5482: in-process cases of the ship:pre gate engine (no process spawn: the predicate shell is a stub);
 * the CLI cases are in tests/milestone-archive.process.test.cjs.
 */

const { describe, test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, runGsdTools, runGsdToolsCaptured } = require('./helpers.cjs');
const { REPARSING_CONSUMERS, UNLOADABLE_ENGINES, writeGateCap, buildGateProject, restoreGateProject, releaseGateProject, disposeGateProject, seedUnreadableAlphaWorkstream } = require('./helpers/ship-gate-fixture.cjs');
const { evaluateCheckPredicate, buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { homePair, setEnvForTest, isolatedEnv } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { findBlockingShipGates, SHIP_MD_OWNED_GATE_CAPS, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_REASON, SHIP_GATE_WARNING_KIND } = require('../gsd-core/bin/lib/milestone.cjs');
const { resolveActiveHooksForPoint } = require('../gsd-core/bin/lib/loop-resolver.cjs');
const { loadRegistry } = require('../gsd-core/bin/lib/capability-loader.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { listMilestonePhaseDirs } = require('../gsd-core/bin/lib/phase-locator.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { WARNING_KEYS, WOULD_REFUSE_FIELDS, check: checkOpenWorkText } = require('../scripts/static-checks/text-contracts/milestone-open-work-workflow-text.cjs');

/** NOT a subprocess spawn timeout. Fixture DATA: a declarative predicate `timeout` (seconds) whose conversion to milliseconds G19b asserts at the shell seam. */
const PREDICATE_TIMEOUT_FIXTURE_SECONDS = 2;
const TIMED_OUT = { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', timedOut: true };

test('the ship.md text contract compares against the gate caps the engine skips', (t) => {
  const predicates = new Map();
  checkOpenWorkText({ doc: (file) => { const d = { satisfies: (fn) => { if (!predicates.has(file)) predicates.set(file, fn); return d; } }; return d; } });
  const holds = () => predicates.get('gsd-core/workflows/ship.md')('capId == "security" capId == "broken-windows"');
  assert.equal(holds(), true);
  SHIP_MD_OWNED_GATE_CAPS.add('third');
  t.after(() => SHIP_MD_OWNED_GATE_CAPS.delete('third'));
  assert.notEqual(holds(), true);
});

describe('ship:pre gate engine in-process (#5482)', () => {
  let project;
  let tmpDir;
  let home;
  const phaseDir = (name) => path.join(tmpDir, '.planning', 'phases', name);
  const phasesDir = () => path.join(tmpDir, '.planning', 'phases');
  // Fault injection through the `deps` parameter (CONTRIBUTING.md): the stub is the bounded shell seam.
  // run-tests exports GSD_HOME, which the capability loader reads before HOME: unset it so the fixture home is the one scanned.
  const withHome = (t, dir) => setEnvForTest(t, { ...homePair(dir), GSD_HOME: undefined });
  const stubDeps = (runBoundedShell) => ({ ...buildPredicateDeps(), runBoundedShell });

  before(() => { project = buildGateProject(); });
  beforeEach(() => {
    restoreGateProject(project);
    ({ tmpDir, home } = project);
  });
  afterEach(() => releaseGateProject(project));
  after(() => disposeGateProject(project));

  // Through the injected clock (the first read sets the deadline, the later ones read `elapsed`): limit-1, limit and limit+1 of the aggregate budget.
  test('G19d a gate that starts after the aggregate budget is spent is unevaluable and refuses under onError halt', (t) => {
    withHome(t, home);
    writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0' }, onError: 'halt' });
    const exitsZero = stubDeps(() => ({ exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }));
    const reasonsAt = (elapsed) => {
      let reads = 0;
      const clock = () => (reads++ === 0 ? 0 : elapsed);
      return findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', clock, exitsZero).blocked.map((b) => b.reason);
    };
    assert.deepEqual(
      [SHIP_GATE_RUN_BUDGET_MS - 1, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_RUN_BUDGET_MS + 1].map(reasonsAt),
      [[], [], [SHIP_GATE_REASON.UNEVALUABLE]],
    );
  });

  test('G19h a running gate is bounded by the time left of the aggregate budget, whatever its own timeout', (t) => {
    withHome(t, home);
    // The timeout (ms) that reaches the shell seam for a declared timeout in seconds (undefined: the default) and the time left in ms.
    const seamMs = (timeout, leftMs) => {
      writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0', ...(timeout === undefined ? {} : { timeout }) }, onError: 'halt' });
      const seen = [];
      let reads = 0;
      const clock = () => (reads++ === 0 ? 0 : SHIP_GATE_RUN_BUDGET_MS - leftMs);
      const deps = stubDeps((opts) => { seen.push(opts.timeoutMs); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; });
      findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', clock, deps);
      return seen[0];
    };
    // Limit-1, limit and limit+1: own timeout 2 s against 2000 ms left.
    assert.deepEqual([1.999, 2, 2.001].map((own) => seamMs(own, 2000)), [1999, 2000, 2000]);
    assert.equal(seamMs(undefined, 1000), 1000);
    fc.assert(fc.property(fc.integer({ min: 1, max: 600 }), fc.integer({ min: 1, max: 300 }), (own, leftSeconds) => {
      // Whole seconds on both sides: the evaluator floors milliseconds, so a fractional left time would lose 1 ms to float rounding.
      assert.equal(seamMs(own, leftSeconds * 1000), Math.min(own, leftSeconds) * 1000);
    }), { numRuns: 25 });
  });

  test('G19i a non-numeric predicate timeout is refused by the evaluator, not replaced by the default', (t) => {
    withHome(t, home);
    writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0', timeout: '30' }, onError: 'halt' });
    const ran = [];
    const deps = stubDeps((opts) => { ran.push(opts); return TIMED_OUT; });
    const { blocked } = findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', undefined, deps);
    assert.deepEqual([blocked.map((b) => b.reason), ran.length], [[SHIP_GATE_REASON.UNEVALUABLE], 0]);
  });

  test('G19g a gate that times out blocks the close whatever its onError (skip included)', (t) => {
    withHome(t, home);
    writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0' }, onError: 'skip' });
    const { blocked, warnings } = findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', undefined, stubDeps(() => TIMED_OUT));
    assert.deepEqual(blocked.map((b) => [b.phase, b.reason, b.details.timedOut]), [['01', SHIP_GATE_REASON.PREDICATE_BLOCKED, true]]);
    assert.deepEqual(warnings, []);
    // The same timeout is unevaluable when the budget, not the predicate, set the limit.
    let reads = 0;
    const lateClock = () => (reads++ === 0 ? 0 : SHIP_GATE_RUN_BUDGET_MS - 1000);
    const cut = findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', lateClock, stubDeps(() => TIMED_OUT));
    assert.deepEqual([cut.blocked, cut.warnings.map((w) => w.kind)], [[], [SHIP_GATE_WARNING_KIND.SKIPPED_PHASE]]);
  });

  // The phase token each gated dir carries: a stubbed gate that always blocks reports it as `phase`.
  const gatedTokens = (t, dirs) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 3' });
    const blocks = stubDeps(() => ({ exitCode: 3, stdout: '', stderr: '', signal: null, timedOut: false }));
    return findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), dirs, SCOPE.COMPLETE, 'v1.0', undefined, blocks).blocked.map((b) => b.phase);
  };
  const writeRoadmap = (phases) => fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `# Roadmap v1.0 MVP\n\n${phases}`);

  // Default deps run no shell here: the artifact predicate reads files; a command gate passes a stub.
  const blockedAt = (dirs, deps) => findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), dirs, SCOPE.COMPLETE, 'v1.0', undefined, deps).blocked;
  // The stub shell exits with the code the gate command names (`exit N`), so no process spawns.
  const exitsWithNamedCode = stubDeps((opts) => ({ exitCode: Number(/exit (\d+)/.exec(opts.command)[1]), stdout: '', stderr: '', signal: null, timedOut: false }));

  test('G9 several gates: an advisory pass then a blocking failure still blocks', (t) => {
    withHome(t, home);
    writeGateCap(home, { gates: [
      { check: { predicate: { kind: 'command-exit-zero', command: 'exit 0' } }, blocking: false, onError: 'skip' },
      { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'halt' },
    ] });
    assert.deepEqual(blockedAt(['01-foundation'], exitsWithNamedCode).map((b) => b.reason), [SHIP_GATE_REASON.PREDICATE_BLOCKED]);
  });

  const gateVerdict = () => {
    const { blocked, warnings } = findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0');
    return { blocked, warnings };
  };

  test('G8 query-kind blocking gate is prose-only: the engine skips it with a warning', (t) => {
    withHome(t, home);
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] });
    assert.deepEqual(gateVerdict(), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.NOT_CHECK_PREDICATE, cap_id: 'open-work' }] });
  });

  test('G11 default security_enforcement + enabled broken-windows without artifacts do not block (ship.md step 6 owns them)', (t) => {
    withHome(t, home);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ workflow: { windows_enforce: true } }));
    assert.deepEqual(gateVerdict(), { blocked: [], warnings: [] });
  });

  test('G10 artifact-frontmatter-equals resolves against each phase dir', (t) => {
    withHome(t, home);
    fs.writeFileSync(path.join(phaseDir('01-foundation'), '01-OPEN-WORK.md'), '---\nstatus: open\n---\n');
    fs.writeFileSync(path.join(phaseDir('02-build'), '02-OPEN-WORK.md'), '---\nstatus: closed\n---\n');
    writeGateCap(home, { predicate: { kind: 'artifact-frontmatter-equals', artifact: 'OPEN-WORK.md', field: 'status', equals: 'closed' } });
    const dirs = ['01-foundation', '02-build'];
    assert.deepEqual(blockedAt(dirs).map((b) => b.phase), ['01']);
    fs.writeFileSync(path.join(phaseDir('01-foundation'), '01-OPEN-WORK.md'), '---\nstatus: closed\n---\n');
    assert.deepEqual(blockedAt(dirs), []);
  });

  test('G12 a phase directory outside the milestone is not evaluated', (t) => {
    fs.mkdirSync(phaseDir('05-later'), { recursive: true });
    const ctx = stubProjectContext(tmpDir);
    const { value: dirs, scope } = listMilestonePhaseDirs(phasesDir(), { ctx, versionOverride: 'v1.0' });
    assert.equal(scope, SCOPE.COMPLETE);
    assert.deepEqual(gatedTokens(t, dirs), ['01', '02']);
  });

  test('G23 a project-code-prefixed phase dir yields the prefixed token', (t) => {
    cleanup(phaseDir('01-foundation'));
    fs.mkdirSync(phaseDir('CK-01-foundation'), { recursive: true });
    assert.deepEqual(gatedTokens(t, ['CK-01-foundation', '02-build']), ['CK-01', '02']);
  });

  test('G24 a dir with no phase token falls back to its whole name as the token', (t) => {
    writeRoadmap('### Phase 1: Foundation\n**Goal:** Setup\n');
    fs.mkdirSync(phaseDir('notes'), { recursive: true });
    assert.deepEqual(gatedTokens(t, ['notes']), ['notes']);
  });

  test('G30 the gate token map reads the current-milestone window of a free-form ROADMAP', (t) => {
    // Free-form ROADMAP (no versioned milestone): the window comes from extractCurrentMilestone.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 1: A\n**Goal:** a\n\n### Phase 2: B\n**Goal:** b\n\n### Phase 3: C\n**Goal:** c\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('01-a'), { recursive: true });
    fs.mkdirSync(phaseDir('02-24-7-autonomy'), { recursive: true });
    assert.deepEqual(gatedTokens(t, ['01-a', '02-24-7-autonomy']), ['01', '02']);
  });

  // The token a gate gets per dir against the phase_number `init.phase-op` hands ship.md for its roadmap id.
  const initPhaseNumber = (id) => {
    const r = runGsdTools(`query init.phase-op ${id}`, tmpDir, isolatedEnv({ home }));
    assert.equal(r.success, true, r.error);
    const init = JSON.parse(r.output);
    assert.equal(init.phase_found, true, r.output);
    return init.phase_number;
  };

  test('G21b each gated dir carries the phase_number init.phase-op reports for its roadmap phase', (t) => {
    const scenarios = [
      { ids: ['1', '1.1'], dirs: ['01-foundation', '01.1-hotfix'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 1.1: Hotfix\n**Goal:** b\n' },
      { ids: ['1'], dirs: ['CK-01-foundation'], phases: '### Phase 1: Foundation\n**Goal:** a\n' },
      { ids: ['1', '2'], dirs: ['01-foundation', '02-24-7-autonomy'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 2: Build\n**Goal:** b\n' },
    ];
    for (const { ids, dirs, phases } of scenarios) {
      for (const d of fs.readdirSync(phasesDir())) cleanup(phaseDir(d));
      for (const d of dirs) fs.mkdirSync(phaseDir(d), { recursive: true });
      writeRoadmap(phases);
      assert.deepEqual(gatedTokens(t, dirs).sort(), ids.map(initPhaseNumber).sort(), dirs.join(','));
    }
  });

  test('G21d each gate gets the requirement ids init.execute-phase reports for its phase', (t) => {
    writeRoadmap('### Phase 1: Foundation\n**Goal:** a\n**Requirements:** [REQ-1,\n  REQ-2]\n\n### Phase 2: Build\n**Goal:** b\n**Requirements:** TBD\n');
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(BOTH_DIRS, stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    const initIds = (id) => {
      const r = runGsdTools(`query init.execute-phase ${id}`, tmpDir, isolatedEnv({ home }));
      assert.equal(r.success, true, r.error);
      return JSON.parse(r.output).phase_req_ids ?? '';
    };
    assert.deepEqual(seen, ['01', '02'].map(initIds));
    assert.deepEqual(seen, ['REQ-1, REQ-2', '']);
    // A gate that blocks on a given id (stubbed: exit 3 for REQ-2) refuses the close for that phase only.
    const onId = stubDeps((opts) => ({ exitCode: opts.env.GSD_GATE_PHASE_REQ_IDS.includes('REQ-2') ? 3 : 0, stdout: '', stderr: '', signal: null, timedOut: false }));
    assert.deepEqual(verdictOf(BOTH_DIRS, onId).blocked.map((b) => [b.phase, b.reason]), [['01', SHIP_GATE_REASON.PREDICATE_BLOCKED]]);
  });

  // A phase number that two milestones reuse: the close of v1.0 reads v1.0's section while STATE.md names v2.0.
  test('G21f a closed version keeps its own requirement ids when STATE.md names a later milestone', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## v1.0 First', '', '### Phase 1: Foundation', '**Goal:** a', '**Requirements:** OLD-1', '',
      '## v2.0 Second', '', '### Phase 1: Foundation', '**Goal:** b', '**Requirements:** NEW-1', '',
    ].join('\n'));
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(['01-foundation'], stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    assert.deepEqual(seen, ['OLD-1']);
  });

  // The version's window lists the phase but its section stands outside it: the ids still come from that section.
  test('G21g a phase section outside the version window still gives its requirement ids', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## v1.0 First', '', '- [ ] **Phase 1: Foundation**', '',
      '## Phase Details', '', '### Phase 1: Foundation', '**Goal:** a', '**Requirements:** REQ-9', '',
    ].join('\n'));
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(['01-foundation'], stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    assert.deepEqual(seen, ['REQ-9']);
  });

  // v1.0 lists the phase only as a bullet: it has no ids, and a later milestone's section of that number is not its own.
  test('G21h a phase with no section of its own gets no ids from a later milestone', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## v1.0 First', '', '- [ ] **Phase 1: Foundation**', '',
      '## v2.0 Second', '', '### Phase 1: Foundation', '**Goal:** b', '**Requirements:** NEW-1', '',
    ].join('\n'));
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(['01-foundation'], stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    assert.deepEqual(seen, ['']);
  });

  // `## Phase Details` belongs to no one milestone, also when a later milestone stands before it.
  test('G21i a later milestone before Phase Details does not hide that section', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## v1.0 First', '', '- [ ] **Phase 1: Foundation**', '',
      '## v2.0 Second', '', '- [ ] **Phase 2: Build**', '',
      '## Phase Details', '', '### Phase 1: Foundation', '**Goal:** a', '**Requirements:** REQ-9', '',
    ].join('\n'));
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(['01-foundation'], stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    assert.deepEqual(seen, ['REQ-9']);
  });

  // A `Phase Details` heading below another milestone's level is that milestone's own.
  test('G21j a deeper Phase Details inside a later milestone gives the close no ids', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## v1.0 First', '', '- [ ] **Phase 1: Foundation**', '',
      '## v2.0 Second', '', '### Phase Details', '', '#### Phase 1: Foundation', '**Goal:** b', '**Requirements:** NEW-1', '',
    ].join('\n'));
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const seen = [];
    verdictOf(['01-foundation'], stubDeps((opts) => { seen.push(opts.env.GSD_GATE_PHASE_REQ_IDS); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; }));
    assert.deepEqual(seen, ['']);
  });

  test('G21e requirement ids that read as a flag make the gate unevaluable', (t) => {
    writeRoadmap('### Phase 1: Foundation\n**Goal:** a\n**Requirements:** --x\n');
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    assert.deepEqual(verdictOf(['01-foundation'], noShell).blocked.map((b) => b.reason), [SHIP_GATE_REASON.UNEVALUABLE]);
  });

  test('G21c a bracket-convention dir resolves to the roadmap id, the token init.phase-op hands ship.md', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## [GSD.02] v1.0\n\n### [GSD.02] 01: Setup\n**Goal:** a\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('GSD.02-01-setup'), { recursive: true });
    assert.deepEqual(gatedTokens(t, ['GSD.02-01-setup']), [initPhaseNumber('01')]);
  });

  test('G19b the predicate timeout reaches the shell seam in milliseconds and a timed-out result blocks', () => {
    const seen = [];
    const deps = stubDeps((opts) => { seen.push(opts.timeoutMs); return TIMED_OUT; });
    const result = evaluateCheckPredicate({
      ctx: stubProjectContext(tmpDir),
      args: ['--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'exit 0', timeout: PREDICATE_TIMEOUT_FIXTURE_SECONDS }), '--phase-dir', phaseDir('01-foundation'), '--phase-number', '01'],
    }, deps);
    assert.deepEqual(seen, [PREDICATE_TIMEOUT_FIXTURE_SECONDS * 1000], 'the predicate timeout (seconds) reaches the shell seam in milliseconds');
    assert.equal(result.block, true);
    assert.equal(result.payload.details.timedOut, true);
  });

  // Engine verdicts the CLI cases of tests/milestone-archive.process.test.cjs no longer assert (ADR-6315:261): the CLI only forwards them.
  const typed = (b) => ({ cap_id: b.cap_id, phase: b.phase, reason: b.reason, details: b.details });
  const exitDetails = (exitCode) => ({ kind: 'command-exit-zero', exitCode, signal: null });
  const BOTH_DIRS = ['01-foundation', '02-build'];
  const verdictOf = (dirs, deps, scope = SCOPE.COMPLETE) => findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), dirs, scope, 'v1.0', undefined, deps);
  // The evaluator turns a throwing stub into the same `unevaluable` verdict, so a forbidden shell call is counted, not thrown.
  const forbidden = [];
  const noShell = stubDeps((...args) => { forbidden.push(args); return { exitCode: 0, stdout: '', stderr: '' }; });
  afterEach(() => assert.deepEqual(forbidden.splice(0), [], 'the predicate shell must not run'));
  const countingShell = () => { const calls = []; return { calls, deps: stubDeps((...args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; }) }; };
  const SKIPPED_GATE = { predicate: { kind: 'command-exit-zero' }, onError: 'skip' };

  test('G1 G4 G13 G19 a failing gate blocks every milestone phase with its typed reason and exit code', (t) => {
    withHome(t, home);
    for (const code of [3, 2]) {
      writeGateCap(home, { command: `exit ${code}` });
      assert.deepEqual(verdictOf(BOTH_DIRS, exitsWithNamedCode).blocked.map(typed), ['01', '02'].map((phase) => ({ cap_id: 'open-work', phase, reason: SHIP_GATE_REASON.PREDICATE_BLOCKED, details: exitDetails(code) })));
    }
  });

  test('G5 a passing gate blocks nothing and warns nothing', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    const { blocked, warnings } = verdictOf(BOTH_DIRS, exitsWithNamedCode);
    assert.deepEqual([blocked, warnings], [[], []]);
  });

  // The audit-milestone report consumes would_refuse; the text contract pins the workflow's `open_work` schema to WOULD_REFUSE_FIELDS.
  test('G13b blocked entries carry exactly the fields the audit-milestone schema names', (t) => {
    withHome(t, home);
    assert.deepEqual(verdictOf(BOTH_DIRS, exitsWithNamedCode).blocked, []);
    writeGateCap(home, { command: 'exit 3' });
    const entries = verdictOf(BOTH_DIRS, exitsWithNamedCode).blocked;
    assert.ok(entries.length > 0);
    for (const e of entries) assert.deepEqual(Object.keys(e).sort(), [...WOULD_REFUSE_FIELDS].sort());
  });

  test('G3 malformed predicate: onError halt blocks, skip warns once per phase with the keys the audit maps (G16h)', (t) => {
    withHome(t, home);
    writeGateCap(home, { predicate: { kind: 'command-exit-zero' } });
    assert.deepEqual(verdictOf(BOTH_DIRS, noShell).blocked.map((b) => b.reason), [SHIP_GATE_REASON.UNEVALUABLE, SHIP_GATE_REASON.UNEVALUABLE]);
    writeGateCap(home, SKIPPED_GATE);
    const { blocked, warnings } = verdictOf(BOTH_DIRS, noShell);
    assert.deepEqual(blocked, []);
    assert.deepEqual(warnings.map((w) => [w.kind, w.cap_id, w.phase]), ['01', '02'].map((phase) => [SHIP_GATE_WARNING_KIND.SKIPPED_PHASE, 'open-work', phase]));
    for (const w of warnings) assert.deepEqual(Object.keys(w).sort(), WARNING_KEYS);
  });

  test('G16 G16e G16f G16g G16d UNREADABLE window scope: halt blocks once, skip warns once, prose-only warns by kind, no capability is silent', (t) => {
    withHome(t, home);
    const unreadable = () => verdictOf([], noShell, SCOPE.UNREADABLE);
    assert.deepEqual(unreadable(), { blocked: [], warnings: [] });
    writeGateCap(home, { command: 'exit 3' });
    const halted = unreadable();
    assert.deepEqual(halted.blocked.map(typed), [{ cap_id: 'open-work', phase: '*', reason: SHIP_GATE_REASON.WINDOW_UNREADABLE, details: null }]);
    assert.deepEqual(halted.warnings, []);
    writeGateCap(home, { command: 'exit 3', onError: 'skip' });
    assert.deepEqual(unreadable(), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.SCOPE_UNREADABLE }] });
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] });
    assert.deepEqual(unreadable(), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.NOT_CHECK_PREDICATE, cap_id: 'open-work' }] });
    const skipGate = { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'skip' };
    writeGateCap(home, { gates: [skipGate, skipGate] });
    assert.deepEqual(unreadable(), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.SCOPE_UNREADABLE }] });
  });

  test('G16c a capability that failed to load never refuses the close: each skipped gate warns with the load error and remedy', (t) => {
    withHome(t, home);
    const predicateGate = { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'halt' };
    writeGateCap(home, { engines: UNLOADABLE_ENGINES, gates: [predicateGate, { check: { query: 'open-work.pending' }, blocking: false, onError: 'skip' }] });
    const { blocked, warnings } = verdictOf(BOTH_DIRS, noShell);
    assert.deepEqual(blocked, []);
    assert.deepEqual(warnings.map((w) => [w.kind, w.cap_id]), Array(2).fill([SHIP_GATE_WARNING_KIND.CAPABILITY_LOAD_FAILED, 'open-work']));
    // The load error, the point and the remedy are the resolver's message, forwarded unchanged.
    const { loadFailedGates } = resolveActiveHooksForPoint(stubProjectContext(tmpDir), 'ship:pre', { quiet: true });
    assert.deepEqual(warnings.map((w) => w.detail), loadFailedGates.map((g) => g.message));
    const { blockedGates } = loadRegistry({ includeInstalled: true, cwd: tmpDir })._overlay;
    assert.deepEqual(loadFailedGates.map((g) => [g.reason, g.removeCommand]), blockedGates.map((g) => [g.reason, 'gsd capability remove open-work']));
    // A directory name that is not a canonical id reaches neither cap_id nor a runnable command.
    cleanup(path.join(home, '.gsd'));
    writeGateCap(home, { id: 'x;touch pwned', engines: UNLOADABLE_ENGINES, command: 'exit 3' });
    assert.deepEqual(verdictOf(BOTH_DIRS, noShell).warnings.map((w) => w.cap_id), ['(invalid id)']);
  });

  test('G16i a skipped copy whose id also loaded is not a skipped gate', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 0' });
    writeGateCap(tmpDir, { engines: UNLOADABLE_ENGINES, command: 'exit 3' });
    assert.deepEqual(verdictOf(BOTH_DIRS, exitsWithNamedCode), { blocked: [], warnings: [] });
  });

  test('the refusal reasons and warning kinds are locked', () => {
    assert.deepEqual(Object.keys(SHIP_GATE_REASON).sort(), ['PREDICATE_BLOCKED', 'UNEVALUABLE', 'WINDOW_UNREADABLE']);
    assert.deepEqual(Object.keys(SHIP_GATE_WARNING_KIND).sort(), ['CAPABILITY_LOAD_FAILED', 'NOT_CHECK_PREDICATE', 'NO_PHASE_DIRS', 'SCOPE_UNREADABLE', 'SKIPPED_PHASE']);
  });

  test('G18 no phase directories: no gate runs, halt blocks once and skip warns once', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(verdictOf([], noShell).blocked.map(typed), [{ cap_id: 'open-work', phase: '*', reason: SHIP_GATE_REASON.UNEVALUABLE, details: null }]);
    writeGateCap(home, { command: 'exit 3', onError: 'skip' });
    assert.deepEqual(verdictOf([], noShell), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.NO_PHASE_DIRS }] });
  });

  test('G18b a phase dir named like a flag is unevaluable, not a gate run with an empty GSD_GATE_PHASE_NUMBER', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != 05' });
    const shell = countingShell();
    assert.deepEqual(verdictOf(['--x'], shell.deps).blocked.map((b) => [b.phase, b.reason]), [['--x', SHIP_GATE_REASON.UNEVALUABLE]]);
    assert.deepEqual(shell.calls, []);
  });

  // One row per consumer that parses its argument as shell again: the gate is unevaluable before any shell runs.
  for (const [consumer, command] of REPARSING_CONSUMERS) {
    test(`G22d ${consumer} re-parses the placeholder: the gate is unevaluable for every phase`, (t) => {
      withHome(t, home);
      writeGateCap(home, { command });
      const shell = countingShell();
      assert.deepEqual(verdictOf(BOTH_DIRS, shell.deps).blocked.map((b) => [b.phase, b.reason]), [['01', SHIP_GATE_REASON.UNEVALUABLE], ['02', SHIP_GATE_REASON.UNEVALUABLE]]);
      assert.deepEqual(shell.calls, []);
    });
  }
});

describe('milestone complete writes stderr only when a ship:pre gate warns (#5482)', () => {
  let project;
  const phaseDir = (name) => path.join(project.tmpDir, '.planning', 'phases', name);
  // The real close writes each gate warning to stderr; it is asserted only as empty or not (ADR-456: stderr text is not asserted).
  const closesWithWarnings = (warns) => {
    const r = runGsdToolsCaptured('milestone complete v1.0 --name MVP --confirm', project.tmpDir, isolatedEnv({ home: project.home }));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stderr !== '', warns, r.stderr);
    assert.equal('gate_warnings' in JSON.parse(r.stdout), warns, r.stdout);
  };
  const closes = (writeCap, warns) => {
    writeGateCap(project.home, writeCap);
    closesWithWarnings(warns);
  };

  // A workstream with phase dirs but no ROADMAP of its own: the window scope is unreadable (#3597).
  // The STATE overwrite drops the asserted milestone: it would draw the base's own progress warning (#3573).
  const seedUnreadable = () => {
    seedUnreadableAlphaWorkstream(project.tmpDir, ['01-a', '02-b']);
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'workstreams', 'alpha', 'STATE.md'), '# GSD State\n');
  };

  before(() => { project = buildGateProject(); });
  beforeEach(() => restoreGateProject(project));
  afterEach(() => releaseGateProject(project));
  after(() => disposeGateProject(project));

  test('a skip gate that cannot be evaluated warns on stderr', () => {
    closes({ predicate: { kind: 'command-exit-zero' }, onError: 'skip' }, true);
  });

  test('a capability that failed to load closes with a stderr warning', () => {
    closes({ command: 'exit 3', engines: UNLOADABLE_ENGINES }, true);
  });

  test('a query-kind blocking gate is prose-only: a stderr warning', () => {
    closes({ gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] }, true);
  });

  test('an unreadable window scope with a skip gate warns on stderr', () => {
    seedUnreadable();
    closes({ command: 'exit 3', onError: 'skip' }, true);
  });

  test('an unreadable window scope without a gate-declaring capability does not warn (control: the base closes silently too)', () => {
    seedUnreadable();
    closesWithWarnings(false);
  });

  test('no phase directories: no gate runs and the close warns on stderr', () => {
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap v1.0 MVP\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    closes({ command: 'exit 3', onError: 'skip' }, true);
  });
});
