'use strict';

/**
 * #5482: in-process cases of the ship:pre gate engine (no process spawn: the predicate shell is a stub);
 * the CLI cases are in tests/milestone-archive.process.test.cjs.
 */

const { describe, test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { writeGateCap, buildGateProject, restoreGateProject, releaseGateProject, disposeGateProject } = require('./helpers/ship-gate-fixture.cjs');
const { evaluateCheckPredicate, buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { withHome } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { findBlockingShipGates, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_REASON } = require('../gsd-core/bin/lib/milestone.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');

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
    const fc = require('./helpers/fast-check-setup.cjs');
    // The timeout (seconds) that reaches the shell seam for a declared timeout (undefined: the default) and the time left.
    const seamSeconds = (timeout, leftMs) => {
      writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0', ...(timeout === undefined ? {} : { timeout }) }, onError: 'halt' });
      const seen = [];
      let reads = 0;
      const clock = () => (reads++ === 0 ? 0 : SHIP_GATE_RUN_BUDGET_MS - leftMs);
      const deps = stubDeps((opts) => { seen.push(opts.timeoutMs / 1000); return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }; });
      findBlockingShipGates(stubProjectContext(tmpDir), phasesDir(), ['01-foundation'], SCOPE.COMPLETE, 'v1.0', clock, deps);
      return seen[0];
    };
    // Limit-1, limit and limit+1: own timeout 2 s against 2000 ms left.
    assert.deepEqual([1.999, 2, 2.001].map((own) => seamSeconds(own, 2000)), [1.999, 2, 2]);
    assert.equal(seamSeconds(undefined, 1000), 1);
    fc.assert(fc.property(fc.integer({ min: 1, max: 600 }), fc.integer({ min: 1, max: 300_000 }), (own, leftMs) => {
      assert.equal(seamSeconds(own, leftMs), Math.min(own, leftMs / 1000));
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

  test('G19b the predicate timeout reaches the shell seam in milliseconds and a timed-out result blocks', () => {
    const seen = [];
    const deps = stubDeps((opts) => { seen.push(opts.timeoutMs); return TIMED_OUT; });
    const result = evaluateCheckPredicate({
      projectDir: tmpDir,
      args: ['--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'exit 0', timeout: PREDICATE_TIMEOUT_FIXTURE_SECONDS }), '--phase-dir', phaseDir('01-foundation'), '--phase-number', '01'],
    }, deps);
    assert.deepEqual(seen, [PREDICATE_TIMEOUT_FIXTURE_SECONDS * 1000], 'the predicate timeout (seconds) reaches the shell seam in milliseconds');
    assert.equal(result.block, true);
    assert.equal(result.payload.details.timedOut, true);
  });
});
