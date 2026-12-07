'use strict';

/**
 * #5482: `milestone complete --confirm` re-checks every blocking `ship:pre` predicate gate against each milestone
 * phase directory and refuses; the fixture capability is an ACTIVE overlay cap under a clean HOME/XDG. Every case
 * spawns the CLI, so they live apart from the in-process suites tests/milestone-archive.test.cjs and tests/ship-gate-in-process.test.cjs.
 * Process-boundary asserts only (ADR-6315:261): exit code, the --json-errors framing, files on disk and stderr as empty or not.
 * The engine verdicts (which phases block, with which reason; which warnings) are asserted in tests/ship-gate-in-process.test.cjs.
 */

const { describe, test, before, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, runGsdTools, runGsdToolsProcess, TOOLS_PATH } = require('./helpers.cjs');
const { GATE_ROADMAP, REPARSING_CONSUMERS, UNLOADABLE_ENGINES, writeGateCap, buildGateProject, restoreGateProject, releaseGateProject, disposeGateProject, seedUnreadableAlphaWorkstream, symlinkDirOrSkip } = require('./helpers/ship-gate-fixture.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { seedWorkstream } = require('./fixtures/index.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

describe('milestone complete writes stderr only when a ship:pre gate warns (#5482)', () => {
  let project;
  const phaseDir = (name) => path.join(project.tmpDir, '.planning', 'phases', name);
  const completeRaw = () => runNode(
    [TOOLS_PATH, 'milestone', 'complete', 'v1.0', '--name', 'MVP', '--confirm'],
    { cwd: project.tmpDir, env: isolatedEnv({ home: project.home }), timeoutMs: PROBE_TIMEOUT_MS },
  );
  // The real close writes each gate warning to stderr; it is asserted only as empty or not (ADR-456: stderr text is not asserted). The warning entries are asserted in tests/ship-gate-in-process.test.cjs.
  const closesWithWarnings = (warns) => {
    const r = completeRaw();
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stderr !== '', warns, r.stderr);
  };
  const closes = (writeCap, warns) => {
    writeGateCap(project.home, writeCap);
    closesWithWarnings(warns);
  };

  // A workstream with phase dirs but no ROADMAP of its own: the window scope is unreadable (#3597).
  const seedUnreadable = () => seedUnreadableAlphaWorkstream(project.tmpDir, ['01-a', '02-b']);

  before(() => { project = buildGateProject(); });
  beforeEach(() => restoreGateProject(project));
  afterEach(() => releaseGateProject(project));
  after(() => disposeGateProject(project));

  test('a skip gate that cannot be evaluated warns on stderr', () => {
    closes({ predicate: { kind: 'command-exit-zero' }, onError: 'skip' }, true);
  });

  test('a query-kind blocking gate is prose-only: a stderr warning', () => {
    closes({ gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }] }, true);
  });

  test('an unreadable window scope with a skip gate warns on stderr', () => {
    seedUnreadable();
    closes({ command: 'exit 3', onError: 'skip' }, true);
  });

  test('an unreadable window scope without a gate-declaring capability does not warn', () => {
    seedUnreadable();
    closesWithWarnings(false);
  });

  test('no phase directories: no gate runs and the close warns on stderr', () => {
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap v1.0 MVP\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    closes({ command: 'exit 3' }, true);
  });
});

const SHELL_ROOT_NAME = 'r$(touch pwned)';
const HOSTILE_ROOT_NAMES = [SHELL_ROOT_NAME, 'r with space', 'ré café', "o'brien", 'r#1', 'r (x)'];
// A gate command that leaves a marker in the phase dir it ran for, then exits with `rest`: the proof that the shell ran the gate for that dir.
const MARK = 'touch "${GSD_GATE_PHASE_DIR}/ran"; ';

describe('milestone complete re-checks blocking ship:pre predicate gates per milestone phase (#5482)', () => {
  let tmpDir;
  let home;
  const env = () => isolatedEnv({ home });
  const completeIn = (cwd, extra = '') =>
    runGsdToolsProcess(`--json-errors milestone complete v1.0 --name MVP --confirm ${extra}`, cwd, env());
  const complete = (extra = '') => completeIn(tmpDir, extra);
  const archived = () => fs.existsSync(path.join(tmpDir, '.planning', 'milestones'));
  const dryRunCheckGates = (cwd = tmpDir) => runGsdToolsProcess('milestone complete v1.0 --name MVP --dry-run --check-gates', cwd, env());
  // JSON.parse that names the raw output when it is not JSON (RULESET.TESTS.diagnostics).
  const parseJson = (text, raw) => {
    try {
      return JSON.parse(text);
    } catch {
      return assert.fail(`not JSON: ${raw}`);
    }
  };
  // A refused close: one --json-errors line with the typed reason, raw output in the failure message so a red run is diagnosable.
  const refusal = (r) => {
    assert.equal(r.success, false, `expected refusal, got: ${r.output}`);
    assert.equal(parseJson(r.error.trim(), r.error).reason, ERROR_REASON.MILESTONE_GATE_BLOCKED, r.error);
  };
  const phaseDir = (name) => path.join(tmpDir, '.planning', 'phases', name);
  const ranIn = (dir) => fs.existsSync(path.join(dir, 'ran'));
  const snapshot = () => fs.readdirSync(tmpDir, { recursive: true }).sort()
    .map((p) => [p, fs.statSync(path.join(tmpDir, p)).isFile() ? fs.readFileSync(path.join(tmpDir, p), 'utf-8') : null]);

  // The fixture is built once; each test starts from a copy of it (the tests write the project and the capability home).
  let project;
  // Hostile-named project roots (a parent dir keeps each name verbatim) and a symlink target: built once in before() (ADR-6315 AC3).
  let hostileRoots;
  let outside;
  before(() => {
    project = buildGateProject();
    const rootsDir = createTempDir('gsd-5482-root-');
    hostileRoots = {};
    for (const [i, name] of HOSTILE_ROOT_NAMES.entries()) {
      hostileRoots[name] = path.join(rootsDir, String(i), name);
      fs.cpSync(project.template, hostileRoots[name], { recursive: true });
    }
    outside = createTempDir('gsd-5482-outside-');
  });
  beforeEach(() => {
    restoreGateProject(project);
    ({ tmpDir, home } = project);
  });
  afterEach(() => releaseGateProject(project));
  after(() => {
    disposeGateProject(project);
    cleanup(path.dirname(path.dirname(hostileRoots[SHELL_ROOT_NAME])));
    cleanup(outside);
  });

  test('G1 blocking predicate exit 3 refuses and mutates nothing', () => {
    writeGateCap(home, { command: 'echo 2 open items >&2; exit 3' });
    const before = snapshot();
    refusal(complete());
    assert.deepEqual(snapshot(), before, 'a refused close must leave the project tree byte-identical');
  });

  for (const [title, cap] of [['passing', { command: 'exit 0' }], ['non-blocking failing', { command: 'exit 1', blocking: false }]]) {
    test(`G2 ${title} gate archives (control: the base archives too)`, () => {
      writeGateCap(home, cap);
      assert.equal(complete().success, true);
    });
  }

  test('G3 malformed predicate under onError halt refuses', () => {
    writeGateCap(home, { predicate: { kind: 'command-exit-zero' } });
    refusal(complete());
    assert.equal(archived(), false);
  });

  test('G4 --dry-run with failing gate exits 0 and mutates nothing', () => {
    writeGateCap(home, { command: 'exit 3' });
    const before = snapshot();
    assert.equal(dryRunCheckGates().success, true);
    assert.deepEqual(snapshot(), before, 'a dry-run must leave the project tree byte-identical');
  });

  test('G5b plain --dry-run runs no gate command; --check-gates runs it', () => {
    writeGateCap(home, { command: MARK + 'exit 0' });
    const r = runGsdToolsProcess('milestone complete v1.0 --name MVP --dry-run', tmpDir, env());
    assert.equal(r.success, true, r.error);
    assert.equal(ranIn(phaseDir('01-foundation')), false, 'a plain dry-run must not run a gate command');
    assert.equal(dryRunCheckGates().success, true);
    assert.equal(ranIn(phaseDir('01-foundation')), true, '--check-gates runs the gate command');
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
    const r = complete();
    assert.equal(r.success, false);
    // The whole stderr is one JSON object, and the message inside it holds no raw newline or escape byte.
    refusal(r);
    const { message } = parseJson(r.error.trim(), r.error);
    assert.deepEqual([message.includes('\n'), message.includes('\u001b')], [false, false], message);
  });

  // --check-gates only widens --dry-run: next to --confirm it changes nothing, and alone it never closes or runs a gate.
  test('G7b --check-gates without --dry-run: --confirm still refuses; with no --confirm nothing runs or closes', () => {
    writeGateCap(home, { command: 'exit 1' });
    refusal(complete('--check-gates'));
    const alone = runGsdToolsProcess('--json-errors milestone complete v1.0 --name MVP --check-gates', tmpDir, env());
    assert.equal(alone.success, false, `expected refusal, got: ${alone.output}`);
    // The missing --confirm refusal carries no reason of its own.
    assert.equal(parseJson(alone.error.trim(), alone.error).reason, ERROR_REASON.UNKNOWN, alone.error);
    assert.equal(archived(), false);
  });

  test('G14 ${GSD_GATE_PHASE_NUMBER} and ${GSD_GATE_PHASE_DIR} reach the gate per phase', () => {
    writeGateCap(home, { command: 'printf %s:%s "${GSD_GATE_PHASE_NUMBER}" "${GSD_GATE_PHASE_DIR}" > "${GSD_GATE_PHASE_DIR}/seen"; exit 3' });
    refusal(complete());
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
    refusal(complete('--force'));
  });

  // Workstream with phase dirs but no ROADMAP of its own (#3597): scope UNREADABLE, archive skipped.
  const seedUnreadable = () => seedUnreadableAlphaWorkstream(tmpDir, ['01-a', '02-b']);

  test('G16 UNREADABLE window scope: a blocking halt gate that cannot run refuses the close, --force does not bypass it', () => {
    seedUnreadable();
    writeGateCap(home, { command: 'exit 3' });
    const before = snapshot();
    refusal(complete());
    refusal(complete('--force'));
    assert.deepEqual(snapshot(), before, 'a refused close must leave the project tree byte-identical');
  });

  test('G17 --no-archive-phases still gates the milestone phases', () => {
    writeGateCap(home, { command: MARK + 'exit 3' });
    refusal(complete('--no-archive-phases'));
    for (const d of ['01-foundation', '02-build']) assert.equal(ranIn(phaseDir(d)), true, d);
  });

  test('G19e a refused close prints exactly one --json-errors line even when a gate also warns (ADR-2619)', () => {
    const blocking = { check: { predicate: { kind: 'command-exit-zero', command: 'exit 3' } }, blocking: true, onError: 'halt' };
    writeGateCap(home, { gates: [{ check: { query: 'status' }, blocking: true, onError: 'halt' }, blocking] });
    refusal(complete());
  });

  test('G19f a refused close for a capability that failed to load prints exactly one --json-errors line', () => {
    writeGateCap(home, { command: 'exit 3', engines: UNLOADABLE_ENGINES });
    refusal(complete());
  });

  // The token a gate gets as GSD_GATE_PHASE_NUMBER per dir against the phase_number `init.phase-op` hands ship.md for its roadmap id.
  const gateTokens = (dirs) => {
    writeGateCap(home, { command: 'printf %s "${GSD_GATE_PHASE_NUMBER}" > "${GSD_GATE_PHASE_DIR}/token"; exit 3' });
    refusal(complete());
    return dirs.map((d) => fs.readFileSync(path.join(phaseDir(d), 'token'), 'utf-8'));
  };
  const initPhaseNumber = (id) => {
    const r = runGsdTools(`query init.phase-op ${id}`, tmpDir, env());
    assert.equal(r.success, true, r.error);
    const init = parseJson(r.output, r.output);
    assert.equal(init.phase_found, true, r.output);
    return init.phase_number;
  };

  test('G21b each gated dir carries the phase_number init.phase-op reports for its roadmap phase', () => {
    const scenarios = [
      { ids: ['1', '1.1'], dirs: ['01-foundation', '01.1-hotfix'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 1.1: Hotfix\n**Goal:** b\n' },
      { ids: ['1'], dirs: ['CK-01-foundation'], phases: '### Phase 1: Foundation\n**Goal:** a\n' },
      { ids: ['1', '2'], dirs: ['01-foundation', '02-24-7-autonomy'], phases: '### Phase 1: Foundation\n**Goal:** a\n\n### Phase 2: Build\n**Goal:** b\n' },
    ];
    for (const { ids, dirs, phases } of scenarios) {
      for (const d of fs.readdirSync(path.dirname(phaseDir('x')))) cleanup(phaseDir(d));
      for (const d of dirs) fs.mkdirSync(phaseDir(d), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `# Roadmap v1.0 MVP\n\n${phases}`);
      assert.deepEqual(gateTokens(dirs).sort(), ids.map(initPhaseNumber).sort(), dirs.join(','));
    }
  });

  test('G21c a bracket-convention dir resolves to the roadmap id, the token init.phase-op hands ship.md', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## [GSD.02] v1.0\n\n### [GSD.02] 01: Setup\n**Goal:** a\n');
    cleanup(phaseDir('01-foundation'));
    cleanup(phaseDir('02-build'));
    fs.mkdirSync(phaseDir('GSD.02-01-setup'), { recursive: true });
    assert.deepEqual(gateTokens(['GSD.02-01-setup']), [initPhaseNumber('01')]);
  });

  test('G22 a double-quoted placeholder in a plain gate command reaches the shell as data: the hostile phase dir name runs no command', () => {
    // relative marker: a path separator or ':' in a dir name is invalid on Windows
    fs.mkdirSync(phaseDir('03-$(touch pwned)'), { recursive: true });
    fs.writeFileSync(path.join(phaseDir('03-$(touch pwned)'), 'OPEN_WORK'), '');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
    writeGateCap(home, { command: MARK + 'test ! -f "${GSD_GATE_PHASE_DIR}/OPEN_WORK" || exit 3' });
    refusal(complete());
    assert.equal(ranIn(phaseDir('03-$(touch pwned)')), true, 'the gate ran for the hostile dir');
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
  });

  // One row per consumer that parses its argument as shell again: the gate is unevaluable (asserted in-process) and the dir name runs nothing.
  for (const [consumer, command] of REPARSING_CONSUMERS) {
    test(`G22d ${consumer} re-parses the placeholder: the close is refused and a $(...) phase dir name creates nothing`, () => {
      fs.mkdirSync(phaseDir('03-$(touch pwned)'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
      writeGateCap(home, { command });
      refusal(complete());
      assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
    });
  }

  test('G22b a double-quoted placeholder in a plain gate command: every phase runs the gate and a hostile project root runs no command', () => {
    const root = hostileRoots[SHELL_ROOT_NAME];
    writeGateCap(home, { command: MARK + 'exit 3' });
    refusal(completeIn(root));
    for (const d of ['01-foundation', '02-build']) assert.equal(ranIn(path.join(root, '.planning', 'phases', d)), true, d);
    assert.equal(fs.existsSync(path.join(root, 'pwned')), false);
  });

  test('G22c roots and phase dirs holding shell characters run the gate; other predicate kinds are unaffected', () => {
    const roots = hostileRoots;
    writeGateCap(home, { command: MARK + 'exit 3' });
    for (const name of HOSTILE_ROOT_NAMES.filter((n) => n !== SHELL_ROOT_NAME)) {
      refusal(completeIn(roots[name]));
      for (const d of ['01-foundation', '02-build']) assert.equal(ranIn(path.join(roots[name], '.planning', 'phases', d)), true, `${name} ${d}`);
    }

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), `${GATE_ROADMAP}\n### Phase 3: Hostile\n**Goal:** c\n`);
    fs.mkdirSync(phaseDir('03-x #y'), { recursive: true });
    refusal(complete());
    for (const d of ['01-foundation', '02-build', '03-x #y']) assert.equal(ranIn(phaseDir(d)), true, d);

    fs.writeFileSync(path.join(roots['r (x)'], '.planning', 'phases', '01-foundation', '01-OPEN-WORK.md'), '---\nstatus: open\n---\n');
    writeGateCap(home, { predicate: { kind: 'artifact-frontmatter-equals', artifact: 'OPEN-WORK.md', field: 'status', equals: 'closed' } });
    refusal(completeIn(roots['r (x)']));
    // Control: only an evaluated predicate passes once the artifact reads closed (an unevaluable one refuses too, onError halt).
    for (const d of ['01-foundation', '02-build']) fs.writeFileSync(path.join(roots['r (x)'], '.planning', 'phases', d, `${d.slice(0, 2)}-OPEN-WORK.md`), '---\nstatus: closed\n---\n');
    const closed = completeIn(roots['r (x)']);
    assert.equal(closed.success, true, closed.error);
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
    writeGateCap(home, { command: MARK + 'exit 3' });
    refusal(complete());
    for (const d of ['01-foundation', '02-build']) assert.equal(ranIn(path.join(ws, 'phases', d)), true, d);
    assert.ok(fs.existsSync(path.join(ws, 'phases', '01-foundation')), 'workstream phase dir must not move on refusal');
  });

  test('G27 a phase dir that is a symlink is not enumerated, so no gate runs on it', (t) => {
    cleanup(phaseDir('02-build'));
    if (!symlinkDirOrSkip(t, outside, phaseDir('02-build'))) return;
    writeGateCap(home, { command: MARK + 'exit 3' });
    refusal(complete('--force'));
    assert.equal(ranIn(phaseDir('01-foundation')), true);
    assert.equal(ranIn(outside), false, 'the gate must not run through the symlink');
  });
});
