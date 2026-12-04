'use strict';

/**
 * #5482: in-process case of the ship:pre gate engine; the CLI cases are in tests/milestone-archive.process.test.cjs.
 */

const { describe, test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildGateProject, restoreGateProject, disposeGateProject } = require('./helpers/ship-gate-fixture.cjs');
const { evaluateCheckPredicate, buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');

/** NOT a subprocess spawn timeout. Fixture DATA: a declarative predicate `timeout` (seconds) whose conversion to milliseconds G19b asserts at the shell seam. */
const PREDICATE_TIMEOUT_FIXTURE_SECONDS = 2;

describe('ship:pre gate engine in-process (#5482)', () => {
  let project;
  let tmpDir;
  const phaseDir = (name) => path.join(tmpDir, '.planning', 'phases', name);

  before(() => {
    project = buildGateProject();
    ({ tmpDir } = project);
  });
  beforeEach(() => restoreGateProject(project));
  after(() => disposeGateProject(project));

  test('G19b the predicate timeout reaches the shell seam in milliseconds and a timed-out result blocks', () => {
    // Fault injection through the `deps` parameter (CONTRIBUTING.md): the stub is the bounded shell seam.
    const timedOut = { exitCode: null, stdout: '', stderr: '', signal: 'SIGTERM', timedOut: true };
    const seen = [];
    const deps = { ...buildPredicateDeps(), runBoundedShell: (opts) => { seen.push(opts.timeoutMs); return timedOut; } };
    const result = evaluateCheckPredicate({
      projectDir: tmpDir,
      args: ['--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'exit 0', timeout: PREDICATE_TIMEOUT_FIXTURE_SECONDS }), '--phase-dir', phaseDir('01-foundation'), '--phase-number', '01'],
    }, deps);
    assert.deepEqual(seen, [PREDICATE_TIMEOUT_FIXTURE_SECONDS * 1000], 'the predicate timeout (seconds) reaches the shell seam in milliseconds');
    assert.equal(result.block, true);
    assert.equal(result.payload.details.timedOut, true);
  });
});
