'use strict';

/**
 * #5482: in-process cases of the ship:pre gate engine (no process spawn: the predicate shell is a stub);
 * the CLI cases are in tests/milestone-archive.process.test.cjs.
 */

const { describe, test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, runGsdTools } = require('./helpers.cjs');
const { UNLOADABLE_ENGINES, writeGateCap, buildGateProject, restoreGateProject, releaseGateProject, disposeGateProject } = require('./helpers/ship-gate-fixture.cjs');
const { evaluateCheckPredicate, buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { homePair, setEnvForTest, isolatedEnv } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { findBlockingShipGates, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_REASON, SHIP_GATE_WARNING_KIND } = require('../gsd-core/bin/lib/milestone.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { listMilestonePhaseDirs } = require('../gsd-core/bin/lib/phase-locator.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { WOULD_REFUSE_FIELDS } = require('../scripts/static-checks/text-contracts/milestone-open-work-workflow-text.cjs');

/** NOT a subprocess spawn timeout. Fixture DATA: a declarative predicate `timeout` (seconds) whose conversion to milliseconds G19b asserts at the shell seam. */
const PREDICATE_TIMEOUT_FIXTURE_SECONDS = 2;
const TIMED_OUT = { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', timedOut: true };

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
      const expected = ids.map((id) => {
        const r = runGsdTools(['query', 'init.phase-op', id], tmpDir, isolatedEnv({ home }));
        assert.equal(r.success, true, r.error);
        const init = JSON.parse(r.output);
        assert.equal(init.phase_found, true, r.output);
        return init.phase_number;
      });
      assert.deepEqual(gatedTokens(t, dirs).sort(), expected.sort(), dirs.join(','));
    }
  });

  test('G21c a bracket-convention dir resolves to the roadmap id, the token init.phase-op hands ship.md', (t) => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## [GSD.02] v1.0\n\n### [GSD.02] 01: Setup\n**Goal:** a\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('GSD.02-01-setup'), { recursive: true });
    const r = runGsdTools(['query', 'init.phase-op', '01'], tmpDir, isolatedEnv({ home }));
    assert.equal(r.success, true, r.error);
    const init = JSON.parse(r.output);
    assert.equal(init.phase_found, true, r.output);
    assert.deepEqual(gatedTokens(t, ['GSD.02-01-setup']), [init.phase_number]);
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
  const noShell = stubDeps(() => assert.fail('the predicate shell must not run'));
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
    assert.deepEqual(warnings.map((w) => [w.kind, w.cap_id, w.phase]), [['skipped_phase', 'open-work', '01'], ['skipped_phase', 'open-work', '02']]);
    for (const w of warnings) assert.deepEqual(Object.keys(w).sort(), ['cap_id', 'detail', 'kind', 'phase']);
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

  test('G16c a capability that failed to load blocks with a typed reason, so no blocks is not read as clean', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 3', engines: UNLOADABLE_ENGINES });
    const { blocked, warnings } = verdictOf(BOTH_DIRS, noShell);
    assert.deepEqual(warnings, []);
    assert.deepEqual(blocked.map(({ cap_id, phase, reason }) => ({ cap_id, phase, reason })), [{ cap_id: 'open-work', phase: '*', reason: SHIP_GATE_REASON.CAPABILITY_LOAD_FAILED }]);
  });

  test('G18 no phase directories: no gate runs and the verdict warns once', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(verdictOf([], noShell), { blocked: [], warnings: [{ kind: SHIP_GATE_WARNING_KIND.NO_PHASE_DIRS }] });
  });

  test('G18b a phase dir named like a flag is unevaluable, not a gate run with an empty GSD_GATE_PHASE_NUMBER', (t) => {
    withHome(t, home);
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != 05' });
    assert.deepEqual(verdictOf(['--x'], noShell).blocked.map((b) => [b.phase, b.reason]), [['--x', SHIP_GATE_REASON.UNEVALUABLE]]);
  });

  // One row per consumer that parses its argument as shell again: the gate is unevaluable before any shell runs.
  for (const [consumer, command] of [
    ['eval', 'eval "test -e \\"${GSD_GATE_PHASE_DIR}/BLOCKER\\""'],
    ['sh -c', 'sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['bash -c', 'bash -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['trap', 'trap "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" EXIT'],
    ['xargs sh -c', 'echo x | xargs sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['find -exec sh -c', 'find . -prune -exec sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" \\;'],
  ]) {
    test(`G22d ${consumer} re-parses the placeholder: the gate is unevaluable for every phase`, (t) => {
      withHome(t, home);
      writeGateCap(home, { command });
      assert.deepEqual(verdictOf(BOTH_DIRS, noShell).blocked.map((b) => [b.phase, b.reason]), [['01', SHIP_GATE_REASON.UNEVALUABLE], ['02', SHIP_GATE_REASON.UNEVALUABLE]]);
    });
  }
});
