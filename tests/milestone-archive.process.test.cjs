'use strict';

/**
 * #5482: `milestone complete --confirm` re-checks every blocking `ship:pre` predicate gate against each milestone
 * phase directory and refuses; the fixture capability is an ACTIVE overlay cap under a clean HOME/XDG. Most cases
 * spawn the CLI (G19b injects the shell seam in-process), so they live apart from the in-process suite tests/milestone-archive.test.cjs.
 */

const { describe, test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, runGsdTools, TOOLS_PATH } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { GATE_ROADMAP, writeGateCap, buildGateProject, restoreGateProject, disposeGateProject, seedUnreadableAlphaWorkstream, symlinkDirOrSkip } = require('./helpers/ship-gate-fixture.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { openWorkYamlFields } = require('../scripts/static-checks/text-contracts/lib/audit-milestone-open-work-step.cjs');
const { seedWorkstream } = require('./fixtures/index.cjs');
const { evaluateCheckPredicate, buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv, withHome } = require('./helpers/isolated-env.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { findBlockingShipGates, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_REASON } = require('../gsd-core/bin/lib/milestone.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

describe('milestone complete reports each ship:pre gate warning as a gate_warnings entry and on stderr (#5482)', () => {
  let project;
  const phaseDir = (name) => path.join(project.tmpDir, '.planning', 'phases', name);
  const completeRaw = () => runNode(
    [TOOLS_PATH, 'milestone', 'complete', 'v1.0', '--name', 'MVP', '--confirm'],
    { cwd: project.tmpDir, env: isolatedEnv({ home: project.home }), timeoutMs: PROBE_TIMEOUT_MS },
  );
  // The typed count: the dry-run JSON lists each gate warning as an entry; the real close writes to stderr, asserted only as present or absent.
  const warningCount = () => {
    const { stdout } = runNode(
      [TOOLS_PATH, 'milestone', 'complete', 'v1.0', '--name', 'MVP', '--dry-run'],
      { cwd: project.tmpDir, env: isolatedEnv({ home: project.home }), timeoutMs: PROBE_TIMEOUT_MS },
    );
    const out = JSON.parse(stdout);
    assert.ok(Array.isArray(out.gate_warnings), `gate_warnings is no array: ${stdout.slice(0, 500)}`);
    return out.gate_warnings.length;
  };
  const closes = (writeCap, warnings) => {
    writeGateCap(project.home, writeCap);
    assert.equal(warningCount(), warnings);
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stderr.trim() !== '', warnings > 0);
  };

  // A workstream with phase dirs but no ROADMAP of its own: the window scope is unreadable (#3597).
  const seedUnreadable = () => seedUnreadableAlphaWorkstream(project.tmpDir, ['01-a', '02-b']);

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
    assert.equal(warningCount(), 0);
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stderr.trim(), '');
  });

  test('a capability that failed to load refuses the close', () => {
    writeGateCap(project.home, { command: 'exit 3' });
    const manifest = path.join(project.home, '.gsd', 'capabilities', 'open-work', 'capability.json');
    const cap = JSON.parse(fs.readFileSync(manifest, 'utf-8'));
    cap.engines = { gsd: '>=999.0.0' };
    fs.writeFileSync(manifest, JSON.stringify(cap));
    assert.equal(warningCount(), 0);
    const r = completeRaw();
    assert.notEqual(r.exitCode, 0);
    assert.notEqual(r.stderr.trim(), '');
  });

  test('no phase directories: no gate runs and the close warns once', () => {
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap v1.0 MVP\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    closes({ command: 'exit 3' }, 1);
  });
});

/** NOT a subprocess spawn timeout. Fixture DATA: a declarative predicate `timeout` (seconds) whose conversion to milliseconds G19b asserts at the shell seam. */
const PREDICATE_TIMEOUT_FIXTURE_SECONDS = 2;
const EXIT3 = { kind: 'command-exit-zero', exitCode: 3, signal: null };

const SHELL_ROOT_NAME = 'r$(touch pwned)';
const HOSTILE_ROOT_NAMES = [SHELL_ROOT_NAME, 'r with space', 'ré café', "o'brien", 'r#1', 'r (x)'];

describe('milestone complete re-checks blocking ship:pre predicate gates per milestone phase (#5482)', () => {
  let tmpDir;
  let home;
  const env = () => isolatedEnv({ home });
  const complete = (extra = '') =>
    runGsdTools(`--json-errors milestone complete v1.0 --name MVP --confirm ${extra}`, tmpDir, env());
  const archived = () => fs.existsSync(path.join(tmpDir, '.planning', 'milestones'));
  // JSON.parse that names the raw output when it is not JSON (RULESET.TESTS.diagnostics).
  const parseJson = (text, raw) => {
    try {
      return JSON.parse(text);
    } catch {
      return assert.fail(`not JSON: ${raw}`);
    }
  };
  // A refused close: typed reason and blocked array, raw output in the failure message so a red run is diagnosable.
  const refusal = (r) => {
    assert.equal(r.success, false, `expected refusal, got: ${r.output}`);
    const err = parseJson(splitLines(r.error.trim()).pop(), r.error);
    assert.equal(err.reason, ERROR_REASON.MILESTONE_GATE_BLOCKED, r.error);
    assert.ok(Array.isArray(err.blocked), `refusal JSON lacks a blocked array: ${r.error}`);
    return err;
  };
  const wouldRefuse = () => gateResult().blocked;
  // A block without its prose gate_message: the typed fields are the contract, the message is for people.
  const typed = (b) => ({ cap_id: b.cap_id, phase: b.phase, reason: b.reason, details: b.details });
  const phaseDir = (name) => path.join(tmpDir, '.planning', 'phases', name);
  // Public boundary: the dry-run JSON carries the blocks (would_refuse) and the typed warnings (gate_warnings).
  const gateResult = (extra = '', cwd = tmpDir) => {
    const r = runGsdTools(`milestone complete v1.0 --name MVP --dry-run ${extra}`, cwd, env());
    assert.equal(r.success, true, r.error);
    const out = parseJson(r.output, r.output);
    assert.ok(Array.isArray(out.would_refuse) && Array.isArray(out.gate_warnings), `dry-run JSON lacks would_refuse/gate_warnings arrays: ${r.output}`);
    return { blocked: out.would_refuse, warnings: out.gate_warnings };
  };
  const snapshot = () => fs.readdirSync(tmpDir, { recursive: true }).sort()
    .map((p) => [p, fs.statSync(path.join(tmpDir, p)).isFile() ? fs.readFileSync(path.join(tmpDir, p), 'utf-8') : null]);

  // The fixture is built once; each test starts from a copy of it (the tests write the project and the capability home).
  // The hostile-named project roots (a parent dir keeps each name verbatim) and a symlink target are built once as well (ADR-6315 AC3).
  let project;
  let rootsDir;
  let outside;
  const roots = {};
  before(() => {
    project = buildGateProject();
    ({ tmpDir, home } = project);
    rootsDir = createTempDir('gsd-5482-root-');
    outside = createTempDir('gsd-5482-outside-');
    for (const [i, name] of HOSTILE_ROOT_NAMES.entries()) {
      roots[name] = path.join(rootsDir, String(i), name);
      fs.cpSync(project.template, roots[name], { recursive: true });
    }
  });
  beforeEach(() => restoreGateProject(project));
  after(() => {
    disposeGateProject(project);
    cleanup(rootsDir);
    cleanup(outside);
  });

  test('G1 blocking predicate exit 3 refuses with typed reason and mutates nothing', () => {
    writeGateCap(home, { command: 'if test "${GSD_GATE_PHASE_NUMBER}" = 01; then echo 2 open items >&2; exit 3; fi' });
    const before = snapshot();
    const err = refusal(complete());
    assert.deepEqual(err.blocked.map(typed), [{ cap_id: 'open-work', phase: '01', reason: 'predicate_blocked', details: EXIT3 }]);
    assert.deepEqual(snapshot(), before, 'a refused close must leave the project tree byte-identical');
  });

  for (const [title, cap] of [['passing', { command: 'exit 0' }], ['non-blocking failing', { command: 'exit 1', blocking: false }]]) {
    test(`G2 ${title} gate archives (control: the base archives too)`, () => {
      writeGateCap(home, cap);
      assert.equal(complete().success, true);
      assert.equal(archived(), true);
    });
  }

  // A gate that cannot be evaluated (no command) under onError skip: one skipped_phase warning per phase (G3, G16h).
  const SKIPPED_GATE = { predicate: { kind: 'command-exit-zero' }, onError: 'skip' };

  test('G3 malformed predicate: onError halt refuses, skip archives with warning', () => {
    writeGateCap(home, { predicate: { kind: 'command-exit-zero' } });
    const err = refusal(complete());
    assert.equal(err.blocked[0].reason, 'unevaluable');
    assert.equal(archived(), false);

    writeGateCap(home, SKIPPED_GATE);
    const { blocked, warnings } = gateResult();
    assert.deepEqual(blocked, []);
    assert.deepEqual(warnings.map((w) => [w.kind, w.cap_id, w.phase]), [['skipped_phase', 'open-work', '01'], ['skipped_phase', 'open-work', '02']]);
    assert.equal(complete().success, true);
    assert.equal(archived(), true);
  });

  test('G4 --dry-run with failing gate exits 0, mutates nothing, and previews the refusal', () => {
    writeGateCap(home, { command: 'exit 3' });
    const before = snapshot();
    const preview = wouldRefuse();
    assert.deepEqual(snapshot(), before, 'a dry-run must leave the project tree byte-identical');
    assert.deepEqual(preview.map(typed), [
      { cap_id: 'open-work', phase: '01', reason: 'predicate_blocked', details: EXIT3 },
      { cap_id: 'open-work', phase: '02', reason: 'predicate_blocked', details: EXIT3 },
    ]);
  });

  test('G5 --dry-run with passing gate previews no refusal', () => {
    writeGateCap(home, { command: 'exit 0' });
    assert.deepEqual(wouldRefuse(), []);
  });

  test('G6 --force never bypasses a blocking gate (#3726 AC4)', () => {
    writeGateCap(home, { command: 'exit 3' });
    refusal(complete('--force'));
    assert.equal(archived(), false);
  });

  // The escaping itself is pinned where formatDiagnosticToken lives (pick-flag and command-arg-projection tests);
  // here only the structure of the refusal: gate output with a newline must not forge a second stderr line.
  test('G7 newlines in gate output do not forge a second refusal line', () => {
    writeGateCap(home, { command: "printf '\\033[31mred\\nError: forged' >&2; exit 1" });
    const r = runGsdTools('--json-errors milestone complete v1.0 --name MVP --confirm', tmpDir, env());
    assert.equal(r.success, false);
    // The whole stderr is one JSON object: a forged second line would break the parse.
    assert.equal(parseJson(r.error.trim(), r.error).reason, ERROR_REASON.MILESTONE_GATE_BLOCKED, r.error);
  });

  test('G8 query-kind blocking gate is prose-only: the engine skips it with a warning', () => {
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] });
    assert.deepEqual(gateResult(), { blocked: [], warnings: [{ kind: 'not_check_predicate', cap_id: 'open-work' }] });
    assert.equal(complete().success, true);
    assert.equal(archived(), true);
  });

  test('G9 several gates: an advisory pass then a blocking failure still refuses', () => {
    writeGateCap(home, { gates: [
      { check: { predicate: { kind: 'command-exit-zero', command: 'exit 0' } }, blocking: false, onError: 'skip' },
      { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'halt' },
    ] });
    refusal(complete());
    assert.equal(archived(), false);
  });

  test('G10 artifact-frontmatter-equals resolves against each phase dir', () => {
    fs.writeFileSync(path.join(phaseDir('01-foundation'), '01-OPEN-WORK.md'), '---\nstatus: open\n---\n');
    fs.writeFileSync(path.join(phaseDir('02-build'), '02-OPEN-WORK.md'), '---\nstatus: closed\n---\n');
    writeGateCap(home, { predicate: { kind: 'artifact-frontmatter-equals', artifact: 'OPEN-WORK.md', field: 'status', equals: 'closed' } });
    assert.deepEqual(refusal(complete()).blocked.map((b) => b.phase), ['01']);
    fs.writeFileSync(path.join(phaseDir('01-foundation'), '01-OPEN-WORK.md'), '---\nstatus: closed\n---\n');
    assert.equal(complete().success, true);
  });

  test('G11 default security_enforcement + enabled broken-windows without artifacts do not refuse (ship.md step 6 owns them)', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ workflow: { windows_enforce: true } }));
    assert.deepEqual(gateResult(), { blocked: [], warnings: [] });
    assert.equal(complete().success, true);
    assert.equal(archived(), true);
  });

  test('G12 a phase directory outside the milestone is not evaluated', () => {
    fs.mkdirSync(phaseDir('05-later'), { recursive: true });
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != 05' });
    assert.deepEqual(wouldRefuse(), []);
    assert.equal(complete().success, true);
  });

  test('G13 two blocked phases both appear in the error details and in would_refuse', () => {
    writeGateCap(home, { command: 'echo open >&2; exit 3' });
    const expected = ['01', '02'].map((phase) => ({ cap_id: 'open-work', phase, reason: 'predicate_blocked', details: EXIT3 }));
    assert.deepEqual(wouldRefuse().map(typed), expected);
    const err = refusal(complete());
    assert.deepEqual(err.blocked.map(typed), expected);
  });

  // The audit-milestone report consumes this JSON; the workflow cannot be executed, so pin the contract it
  // reads: the `open_work` item of its YAML schema (parsed) must have exactly the CLI's would_refuse entry keys.
  test('G13b the audit-milestone report schema has exactly the fields would_refuse entries carry', () => {
    const named = openWorkYamlFields(fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'audit-milestone.md'), 'utf-8'));
    assert.deepEqual(wouldRefuse(), []);
    writeGateCap(home, { command: 'exit 3' });
    const entries = wouldRefuse();
    assert.ok(Array.isArray(entries) && entries.length > 0);
    for (const e of entries) assert.deepEqual(Object.keys(e).sort(), [...named].sort());
  });

  test('G14 ${GSD_GATE_PHASE_NUMBER} and ${GSD_GATE_PHASE_DIR} reach the gate per phase', () => {
    writeGateCap(home, { command: 'printf %s:%s "${GSD_GATE_PHASE_NUMBER}" "${GSD_GATE_PHASE_DIR}" > "${GSD_GATE_PHASE_DIR}/seen"; exit 3' });
    assert.deepEqual(wouldRefuse().map((b) => b.phase), ['01', '02']);
    for (const [num, dir] of [['01', '01-foundation'], ['02', '02-build']]) {
      assert.equal(fs.readFileSync(path.join(phaseDir(dir), 'seen'), 'utf-8'), `${num}:${fs.realpathSync(phaseDir(dir))}`);
    }
  });

  test('G15 TRUNCATED window with --force widens the gated set to every phase dir on disk', () => {
    // Heading found but its section ends before the phase entries (#3166): --force overrides the
    // scope refusal and the filter degrades to pass-all, so the backstop gates every directory.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## v1.0 MVP\n\nNotes.\n\n## v2.0 Next\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 2: Build\n**Goal:** Build\n');
    fs.mkdirSync(phaseDir('05-later'), { recursive: true });
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != 05' });
    assert.equal(complete().success, false, 'fixture must be TRUNCATED: the close refuses without --force');
    assert.equal(archived(), false);
    assert.deepEqual(refusal(complete('--force')).blocked.map((b) => b.phase), ['05']);
  });

  // Workstream with phase dirs but no ROADMAP of its own (#3597): scope UNREADABLE, archive skipped.
  const seedUnreadable = () => seedUnreadableAlphaWorkstream(tmpDir, ['01-a', '02-b']);

  test('G16 UNREADABLE window scope: a blocking halt gate that cannot run refuses the close, --force does not bypass it', () => {
    seedUnreadable();
    writeGateCap(home, { command: 'exit 3' });
    const unreadable = gateResult();
    assert.deepEqual(unreadable.blocked.map(typed), [{ cap_id: 'open-work', phase: '*', reason: 'window_unreadable', details: null }]);
    assert.deepEqual(unreadable.warnings, []);
    const before = snapshot();
    assert.deepEqual(refusal(complete()).blocked.map((b) => b.phase), ['*']);
    assert.deepEqual(refusal(complete('--force')).blocked.map((b) => b.phase), ['*']);
    assert.deepEqual(snapshot(), before, 'a refused close must leave the project tree byte-identical');
  });

  test('G16e UNREADABLE window scope with an onError skip gate: a warning says so and the close proceeds', () => {
    seedUnreadable();
    writeGateCap(home, { command: 'exit 3', onError: 'skip' });
    assert.deepEqual(gateResult(), { blocked: [], warnings: [{ kind: 'scope_unreadable' }] });
    assert.equal(complete().success, true);
  });

  test('G16f UNREADABLE window scope: a prose-only gate is skipped with its own warning, never refused', () => {
    seedUnreadable();
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] });
    assert.deepEqual(gateResult(), { blocked: [], warnings: [{ kind: 'not_check_predicate', cap_id: 'open-work' }] });
  });

  test('G16g UNREADABLE window scope: two skip gates report the unreadable scope once', () => {
    seedUnreadable();
    const skipGate = { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'skip' };
    writeGateCap(home, { gates: [skipGate, skipGate] });
    assert.deepEqual(gateResult(), { blocked: [], warnings: [{ kind: 'scope_unreadable' }] });
  });

  test('G16d UNREADABLE window scope without a gate-declaring capability: no warning', () => {
    seedUnreadable();
    assert.deepEqual(gateResult(), { blocked: [], warnings: [] });
    assert.equal(complete().success, true);
  });

  test('G16c a capability that failed to load refuses the close, so would_refuse [] is not read as clean', () => {
    writeGateCap(home, { command: 'exit 3' });
    const manifest = path.join(home, '.gsd', 'capabilities', 'open-work', 'capability.json');
    const cap = JSON.parse(fs.readFileSync(manifest, 'utf-8'));
    cap.engines = { gsd: '>=999.0.0' };
    fs.writeFileSync(manifest, JSON.stringify(cap));
    const { blocked, warnings } = gateResult();
    assert.deepEqual(warnings, []);
    assert.deepEqual(blocked.map(({ cap_id, phase, reason }) => ({ cap_id, phase, reason })), [{ cap_id: 'open-work', phase: '*', reason: 'capability_load_failed' }]);
    assert.equal(complete().success, false);
  });

  // The audit maps each key of a gate_warnings entry to an open_work key; the contract milestone-open-work-workflow-text pins the workflow side.
  test('G16h a skipped_phase gate_warnings entry carries exactly the keys the audit maps', () => {
    writeGateCap(home, SKIPPED_GATE);
    const [entry] = gateResult().warnings;
    assert.deepEqual(Object.keys(entry).sort(), ['cap_id', 'detail', 'kind', 'phase']);
  });

  test('G17 --no-archive-phases still gates the milestone phases', () => {
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(refusal(complete('--no-archive-phases')).blocked.map((b) => b.phase), ['01', '02']);
  });

  test('G18 no phase directories: no gate runs and the close proceeds', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap v1.0 MVP\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(gateResult(), { blocked: [], warnings: [{ kind: 'no_phase_dirs' }] });
    assert.equal(complete().success, true);
  });

  test('G18b a phase dir named like a flag is unevaluable, not a gate run with an empty GSD_GATE_PHASE_NUMBER', () => {
    // The truncated window with --force gates every dir on disk (G15), so the flag-like dir is reached.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## v1.0 MVP\n\nNotes.\n\n## v2.0 Next\n\n### Phase 1: Foundation\n**Goal:** Setup\n');
    fs.mkdirSync(phaseDir('--x'), { recursive: true });
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != 05' });
    const blocked = gateResult('--force').blocked.filter((b) => b.phase === '--x');
    assert.deepEqual(blocked.map((b) => [b.phase, b.reason]), [['--x', 'unevaluable']]);
  });

  test('G19 a stdout-only failure refuses with the typed reason and its exit code', () => {
    writeGateCap(home, { command: 'echo only-stdout; exit 2' });
    assert.deepEqual(refusal(complete()).blocked.map(typed), [
      { cap_id: 'open-work', phase: '01', reason: 'predicate_blocked', details: { ...EXIT3, exitCode: 2 } },
      { cap_id: 'open-work', phase: '02', reason: 'predicate_blocked', details: { ...EXIT3, exitCode: 2 } },
    ]);
  });

  test('G19e a refused close prints exactly one --json-errors line even when a gate also warns (ADR-2619)', () => {
    const blocking = { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'halt' };
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }, blocking] });
    const r = complete();
    refusal(r);
    parseJson(r.error.trim(), r.error);
  });

  test('G19f a refused close for a capability that failed to load prints exactly one --json-errors line', () => {
    writeGateCap(home, { command: 'exit 3' });
    const manifest = path.join(home, '.gsd', 'capabilities', 'open-work', 'capability.json');
    const cap = JSON.parse(fs.readFileSync(manifest, 'utf-8'));
    cap.engines = { gsd: '>=999.0.0' };
    fs.writeFileSync(manifest, JSON.stringify(cap));
    const r = complete();
    assert.deepEqual(refusal(r).blocked.map((b) => b.reason), [SHIP_GATE_REASON.CAPABILITY_LOAD_FAILED]);
    parseJson(r.error.trim(), r.error);
  });

  // In-process through the injected clock (the first read sets the deadline, the later ones read `elapsed`): limit-1, limit and limit+1 of the aggregate budget.
  test('G19d a gate that starts after the aggregate budget is spent is unevaluable and refuses under onError halt', (t) => {
    withHome(t, home);
    writeGateCap(home, { predicate: { kind: 'command-exit-zero', command: 'exit 0' }, onError: 'halt' });
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    const reasonsAt = (elapsed) => {
      let reads = 0;
      const clock = () => (reads++ === 0 ? 0 : elapsed);
      return findBlockingShipGates(stubProjectContext(tmpDir), phasesDir, ['01-foundation'], SCOPE.COMPLETE, 'v1.0', clock).blocked.map((b) => b.reason);
    };
    assert.deepEqual(
      [SHIP_GATE_RUN_BUDGET_MS - 1, SHIP_GATE_RUN_BUDGET_MS, SHIP_GATE_RUN_BUDGET_MS + 1].map(reasonsAt),
      [[], [], ['unevaluable']],
    );
  });

  test('G19b the predicate timeout reaches the shell seam in milliseconds and a timed-out result blocks (in-process, injected seam)', () => {
    // In-process fault injection through the `deps` parameter (CONTRIBUTING.md): the stub is the bounded shell seam.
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

  test('G21 a decimal phase dir yields the token init hands ship.md', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** a\n\n### Phase 1.1: Hotfix\n**Goal:** b\n');
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('01.1-hotfix'), { recursive: true });
    writeGateCap(home, { command: 'echo "${GSD_GATE_PHASE_NUMBER}" >&2; exit 3' });
    assert.deepEqual(wouldRefuse().map((b) => b.phase), ['01', '01.1']);
  });

  test('G22 a double-quoted placeholder in a plain gate command reaches the shell as data: the hostile phase dir name runs no command', () => {
    // relative marker: a path separator or ':' in a dir name is invalid on Windows
    fs.mkdirSync(phaseDir('03-$(touch pwned)'), { recursive: true });
    fs.writeFileSync(path.join(phaseDir('03-$(touch pwned)'), 'OPEN_WORK'), '');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
    writeGateCap(home, { command: 'test ! -f "${GSD_GATE_PHASE_DIR}/OPEN_WORK" || exit 3' });
    assert.deepEqual(wouldRefuse().map((b) => [b.phase, b.reason, b.details.exitCode]), [['03', 'predicate_blocked', 3]]);
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
  });

  // One row per consumer that parses its argument as shell again: the gate is unevaluable and the dir name runs nothing.
  for (const [consumer, command] of [
    ['eval', 'eval "test -e \\"${GSD_GATE_PHASE_DIR}/BLOCKER\\""'],
    ['sh -c', 'sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['bash -c', 'bash -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['trap', 'trap "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" EXIT'],
    ['xargs sh -c', 'echo x | xargs sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
    ['find -exec sh -c', 'find . -prune -exec sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" \\;'],
  ]) {
    test(`G22d ${consumer} re-parses the placeholder: the gate is unevaluable and a $(...) phase dir name creates nothing`, () => {
      fs.mkdirSync(phaseDir('03-$(touch pwned)'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
      writeGateCap(home, { command });
      assert.deepEqual(wouldRefuse().map((b) => [b.phase, b.reason]), [['01', 'unevaluable'], ['02', 'unevaluable'], ['03', 'unevaluable']]);
      assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
    });
  }

  test('G21b each gated dir carries the phase_number init.phase-op reports for its roadmap phase', () => {
    const scenarios = [
      { ids: ['1', '1.1'], dirs: ['01-foundation', '01.1-hotfix'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 1.1: Hotfix\n**Goal:** b\n' },
      { ids: ['1'], dirs: ['CK-01-foundation'], phases: '### Phase 1: Foundation\n**Goal:** a\n' },
      { ids: ['1', '2'], dirs: ['01-foundation', '02-24-7-autonomy'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 2: Build\n**Goal:** b\n' },
    ];
    writeGateCap(home, { command: 'echo "${GSD_GATE_PHASE_NUMBER}" >&2; exit 3' });
    for (const { ids, dirs, phases } of scenarios) {
      for (const d of fs.readdirSync(path.join(tmpDir, '.planning', 'phases'))) cleanup(phaseDir(d));
      for (const d of dirs) fs.mkdirSync(phaseDir(d), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `# Roadmap v1.0 MVP\n\n${phases}`);
      const expected = ids.map((id) => {
        const r = runGsdTools(['query', 'init.phase-op', id], tmpDir, env());
        assert.equal(r.success, true, r.error);
        const init = parseJson(r.output, r.output);
        assert.equal(init.phase_found, true, r.output);
        return init.phase_number;
      });
      assert.deepEqual(wouldRefuse().map((b) => b.phase).sort(), expected.sort(), dirs.join(','));
    }
  });

  test('G21c a bracket-convention dir resolves to the roadmap id, the token init.phase-op hands ship.md', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## [GSD.02] v1.0\n\n### [GSD.02] 01: Setup\n**Goal:** a\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('GSD.02-01-setup'), { recursive: true });
    writeGateCap(home, { command: 'exit 3' });
    const r = runGsdTools(['query', 'init.phase-op', '01'], tmpDir, env());
    assert.equal(r.success, true, r.error);
    const init = parseJson(r.output, r.output);
    assert.equal(init.phase_found, true, r.output);
    assert.deepEqual(wouldRefuse().map((b) => b.phase), [init.phase_number]);
  });

  test('G22b a double-quoted placeholder in a plain gate command: every phase runs the gate and a hostile project root runs no command', () => {
    const root = roots[SHELL_ROOT_NAME];
    for (const d of ['01-foundation', '02-build']) fs.writeFileSync(path.join(root, '.planning', 'phases', d, 'OPEN_WORK'), '');
    writeGateCap(home, { command: 'test ! -f "${GSD_GATE_PHASE_DIR}/OPEN_WORK" || exit 3' });
    const { blocked } = gateResult('', root);
    assert.deepEqual(blocked.map((b) => [b.phase, b.reason, b.details.exitCode]), [['01', 'predicate_blocked', 3], ['02', 'predicate_blocked', 3]]);
    assert.equal(fs.existsSync(path.join(root, 'pwned')), false);
  });

  test('G22c roots and phase dirs holding shell characters run the gate; other predicate kinds are unaffected', () => {
    writeGateCap(home, { command: 'test ! -f "${GSD_GATE_PHASE_DIR}/OPEN_WORK" || exit 3' });
    for (const d of ['01-foundation', '02-build']) fs.writeFileSync(path.join(phaseDir(d), 'OPEN_WORK'), '');
    for (const name of HOSTILE_ROOT_NAMES.filter((n) => n !== SHELL_ROOT_NAME)) {
      for (const d of ['01-foundation', '02-build']) fs.writeFileSync(path.join(roots[name], '.planning', 'phases', d, 'OPEN_WORK'), '');
      const { blocked } = gateResult('', roots[name]);
      assert.deepEqual(blocked.map((b) => b.reason), ['predicate_blocked', 'predicate_blocked'], name);
      for (const b of blocked) assert.equal(b.details.exitCode, 3, name);
    }

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
    fs.mkdirSync(phaseDir('03-x #y'), { recursive: true });
    fs.writeFileSync(path.join(phaseDir('03-x #y'), 'OPEN_WORK'), '');
    assert.deepEqual(wouldRefuse().map((b) => b.phase), ['01', '02', '03']);

    fs.writeFileSync(path.join(roots['r (x)'], '.planning', 'phases', '01-foundation', '01-OPEN-WORK.md'), '---\nstatus: open\n---\n');
    writeGateCap(home, { predicate: { kind: 'artifact-frontmatter-equals', artifact: 'OPEN-WORK.md', field: 'status', equals: 'closed' } });
    const blocked = gateResult('', roots['r (x)']).blocked;
    assert.ok(blocked.length > 0);
    for (const b of blocked) assert.equal(b.reason, 'predicate_blocked');
  });

  test('G30 the gate token map reads the current-milestone window of a free-form ROADMAP', () => {
    // Free-form ROADMAP (no versioned milestone): the window comes from extractCurrentMilestone.
    // --force skips the unstarted-phase guard, so only the token map is exercised.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 1: A\n**Goal:** a\n\n### Phase 2: B\n**Goal:** b\n\n### Phase 3: C\n**Goal:** c\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('01-a'), { recursive: true });
    fs.mkdirSync(phaseDir('02-24-7-autonomy'), { recursive: true });
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(refusal(complete('--force')).blocked.map((b) => b.phase), ['01', '02']);
  });

  test('G23 a project-code-prefixed phase dir yields the prefixed token', () => {
    cleanup(phaseDir('01-foundation'));
    fs.mkdirSync(phaseDir('CK-01-foundation'), { recursive: true });
    writeGateCap(home, { command: 'echo "${GSD_GATE_PHASE_NUMBER}" >&2; exit 3' });
    assert.deepEqual(wouldRefuse().map((b) => b.phase), ['CK-01', '02']);
  });

  test('G24 a dir with no phase token falls back to its whole name as the token', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## v1.0 MVP\n\nNotes.\n\n## v2.0 Next\n\n### Phase 1: Foundation\n**Goal:** Setup\n');
    fs.mkdirSync(phaseDir('notes'), { recursive: true });
    writeGateCap(home, { command: 'test "${GSD_GATE_PHASE_NUMBER}" != notes' });
    assert.ok(refusal(complete('--force')).blocked.some((b) => b.phase === 'notes'));
  });

  test('G25 --archive-quick with a refusal leaves quick tasks and the planning tree untouched', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'quick', '260101-abc-task'), { recursive: true });
    writeGateCap(home, { command: 'exit 3' });
    const before = snapshot();
    refusal(complete('--archive-quick'));
    assert.deepEqual(snapshot(), before);
  });

  test('G26 workstream mode: the gate runs over the workstream phase dirs and refuses', () => {
    const ws = seedWorkstream(tmpDir, { name: 'alpha', state: '---\nmilestone: v1.0\n---\n\n# GSD State\n', roadmap: GATE_ROADMAP, active: true });
    for (const d of ['01-foundation', '02-build']) fs.mkdirSync(path.join(ws, 'phases', d), { recursive: true });
    writeGateCap(home, { command: 'exit 3' });
    const err = refusal(complete());
    assert.deepEqual(err.blocked.map((b) => b.phase), ['01', '02']);
    assert.ok(fs.existsSync(path.join(ws, 'phases', '01-foundation')), 'workstream phase dir must not move on refusal');
  });

  test('G27 a phase dir that is a symlink is not enumerated, so no gate runs on it', (t) => {
    cleanup(phaseDir('02-build'));
    if (!symlinkDirOrSkip(t, outside, phaseDir('02-build'))) return;
    writeGateCap(home, { command: 'exit 3' });
    assert.deepEqual(refusal(complete('--force')).blocked.map((b) => b.phase), ['01']);
    assert.ok(fs.existsSync(outside));
  });
});
