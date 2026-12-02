'use strict';

/**
 * #5482: a `milestone complete --confirm` that proceeds past a ship:pre gate warning writes one stderr line per
 * warning. Stderr is visible only to a raw process spawn, so these cases live apart from the in-process suite
 * tests/milestone-archive.test.cjs, which asserts the typed gate_warnings of the dry-run JSON.
 */

const { describe, test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { writeGateCap, buildGateProject, restoreGateProject, disposeGateProject } = require('./helpers/ship-gate-fixture.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { seedWorkstream } = require('./fixtures/index.cjs');

describe('milestone complete writes one stderr line per ship:pre gate warning (#5482)', () => {
  let project;
  const phaseDir = (name) => path.join(project.tmpDir, '.planning', 'phases', name);
  const completeRaw = () => runNode(
    [TOOLS_PATH, 'milestone', 'complete', 'v1.0', '--name', 'MVP', '--confirm'],
    { cwd: project.tmpDir, env: isolatedEnv({ home: project.home }), timeoutMs: PROBE_TIMEOUT_MS },
  );
  // Structure only, no rendered text: the number of non-empty stderr lines.
  const stderrWarningLines = (r) => splitLines(r.stderr.trim()).filter((line) => line !== '').length;
  const closes = (writeCap, lines) => {
    writeGateCap(project.home, writeCap);
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(stderrWarningLines(r), lines);
  };

  // A workstream with phase dirs but no ROADMAP of its own: the window scope is unreadable (#3597).
  const seedUnreadable = () => {
    const ws = seedWorkstream(project.tmpDir, { name: 'alpha', state: '---\nmilestone: v1.0\n---\n\n# GSD State\n', active: true });
    for (const dir of ['01-a', '02-b']) fs.mkdirSync(path.join(ws, 'phases', dir), { recursive: true });
  };

  before(() => { project = buildGateProject(); });
  beforeEach(() => restoreGateProject(project));
  after(() => disposeGateProject(project));

  test('a skip gate that cannot be evaluated warns once per phase', () => {
    closes({ predicate: { kind: 'command-exit-zero' }, onError: 'skip' }, 2);
  });

  test('a query-kind blocking gate is prose-only: one warning', () => {
    closes({ gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] }, 1);
  });

  test('an unreadable window scope with a skip gate warns once', () => {
    seedUnreadable();
    closes({ command: 'exit 3', onError: 'skip' }, 1);
  });

  test('an unreadable window scope without a gate-declaring capability does not warn', () => {
    seedUnreadable();
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(stderrWarningLines(r), 0);
  });

  test('a capability that failed to load closes without a gate', () => {
    writeGateCap(project.home, { command: 'exit 3' });
    const manifest = path.join(project.home, '.gsd', 'capabilities', 'open-work', 'capability.json');
    const cap = JSON.parse(fs.readFileSync(manifest, 'utf-8'));
    cap.engines = { gsd: '>=999.0.0' };
    fs.writeFileSync(manifest, JSON.stringify(cap));
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
  });

  test('no phase directories: no gate runs and the close warns once', () => {
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap v1.0 MVP\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    closes({ command: 'exit 3' }, 1);
  });
});
