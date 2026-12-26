'use strict';

/**
 * Platform-sensitive tests split out of tests/phase.test.cjs (#5074).
 *
 * scripts/gen-platform-conformance-tier.cjs selects whole files for the real-OS
 * (Windows/macOS) conformance tier. The tests below carry the platform signal, so
 * they live here; tests/phase.test.cjs stays signal-free and runs on Linux only.
 * Linux lanes run both files. Add a new platform-sensitive test HERE, not in the
 * base file — the generator fails if a split base regains a platform signal.
 *
 * Moved tests and why each needs a real OS:
 * - "#3785 adversarial: two plan IDs differing only by case produce a collision
 *   error" — skip-gated on `process.platform !== 'linux'`: the collision this
 *   test proves can only be constructed on a case-sensitive filesystem
 *   (process-platform).
 * - "an fs failure inside the staleness check adds a warning; completion routing
 *   is unchanged" — skip-gated on `process.platform === 'win32'` and builds a
 *   dangling symlink to force a real ENOENT inside the staleness check;
 *   symlink creation needs privilege on Windows (process-platform,
 *   win32-darwin-literal, symlink-keyword).
 * - "a BLOCKED completion (status=human_needed) with an indeterminate staleness
 *   check still blocks, but the error note says so" — same dangling-symlink
 *   fault injection as the test above, opposite (blocked) branch
 *   (process-platform, win32-darwin-literal, symlink-keyword).
 * - "phase remove: summary files stop the delete (#7521)": the line-break and
 *   quote names, the FIFO, the file link and the trailing-space name are
 *   skip-gated on `process.platform === 'win32'`; the dead `plans` and `phases`
 *   links and the linked phase folders are junctions on Windows
 *   (process-platform, win32-darwin-literal, symlink-keyword).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { assertSeamExit, runGit, runHook, runNode } = require('./helpers/process-seam.cjs');
const { writeMethodFailurePreload } = require('./helpers/fs-failure.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { join } = path;

describe('phase-plan-index command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // #3785 adversarial: two plan IDs that are identical when case-folded must
  // fail fast with a clear error instead of silently routing edges to the wrong plan.
  // This test can only run on Linux where the filesystem is case-sensitive.
  // On macOS/Windows (case-insensitive FS), writing both files silently collapses
  // them to one file, so the collision scenario cannot be triggered via disk.
  test('#3785 adversarial: two plan IDs differing only by case produce a collision error', {
    skip: process.platform !== 'linux' ? 'case-insensitive filesystem — collision test requires Linux' : false,
  }, () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '21-collision');
    fs.mkdirSync(phaseDir, { recursive: true });

    // '21-01-auth-PLAN.md' → id '21-01-auth'
    // '21-01-Auth-PLAN.md' → id '21-01-Auth'
    // Both lowercase to '21-01-auth' — collision.
    fs.writeFileSync(
      path.join(phaseDir, '21-01-auth-PLAN.md'),
      `---\nautonomous: true\ndepends_on: []\n---\n<objective>lowercase.</objective>\n`,
    );
    fs.writeFileSync(
      path.join(phaseDir, '21-01-Auth-PLAN.md'),
      `---\nautonomous: true\ndepends_on: []\n---\n<objective>uppercase.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 21', tmpDir);
    // The command must exit with an error (non-success) naming the collision.
    assert.ok(!result.success, 'phase-plan-index must fail when two plan IDs collide under case-folding');
    assert.ok(
      /collision/i.test(result.error ?? result.output ?? ''),
      `Error output must mention 'collision', got: ${result.error ?? result.output}`,
    );
  });
});

// ── Fixture builder (duplicated from tests/phase.test.cjs's module-scope
// helper — the base file's createFixture/writePassedVerificationFile/
// capturePhaseComplete are used by hundreds of unrelated, non-platform tests
// there and are not exported, so the two tests below reproduce only what
// they need). ─────────────────────────────────────────────────────────────

function writePassedVerificationFile(phaseDir, phase = '01') {
  fs.writeFileSync(path.join(phaseDir, `${phase}-VERIFICATION.md`), [
    '---',
    'status: passed',
    '---',
    '',
    '# Verification',
    '',
  ].join('\n'));
}

/**
 * Creates a minimal fixture project with:
 *   - ROADMAP.md with a 4-column progress table (Phase | Plans | Status | Completed)
 *   - REQUIREMENTS.md with a phase-scoped REQ-ID and Traceability row
 *   - STATE.md with Completed Phases: 0 and Total Phases: 2 (Progress 0%)
 *   - Phase 01 directory with one plan+summary (to satisfy phase complete guard)
 *   - Phase 02 directory (next phase)
 */
function createFixture(prefix = 'gsd-4-regression-', phase01DirName = '01-foundation') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const planningDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planningDir, 'phases');
  fs.mkdirSync(phasesDir, { recursive: true });

  // ROADMAP.md: Phase 01 not yet complete, Phase 02 not started
  // 4-column progress table: Phase | Plans Complete | Status | Completed
  const roadmap = [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Foundation',
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Requirements:** REQ-1',
    '**Plans:** 1 plans',
    '',
    '### Phase 02: API',
    '**Goal:** Build the API',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |',
    '| 02. API | 0/1 | Not started | - |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmap);

  const requirements = [
    '# Requirements',
    '',
    '## Functional Requirements',
    '',
    '- [ ] **REQ-1** Foundation must be complete.',
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    '| REQ-1 | Phase 01 | Pending |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'REQUIREMENTS.md'), requirements);

  // STATE.md: Completed Phases: 0, Total Phases: 2, Progress: 0%
  // Uses body-field format (bold **Field:** value) so the CJS handler's
  // stateExtractField/stateReplaceField path is exercised.
  const state = [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Current Plan:** 01-01',
    '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'STATE.md'), state);

  // Phase 01 directory with a PLAN and SUMMARY so phase complete guard passes
  const phase01Dir = path.join(phasesDir, phase01DirName);
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');
  writePassedVerificationFile(phase01Dir);

  // Phase 02 directory (needed for "next phase" detection)
  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  return tmpDir;
}

function capturePhaseComplete(t, cwd, phaseNum) {
  const result = runGsdTools(['phase', 'complete', String(phaseNum)], cwd);
  if (!result.success) {
    // Surface exitCode/error verbatim so a real failure never presents as a
    // downstream `JSON.parse('')` error, and so assert.throws() callers keep
    // matching against the real stderr text (e.g. "verification is
    // incomplete...").
    throw new Error(
      result.error || `cmdPhaseComplete failed (exitCode=${result.exitCode})`,
    );
  }
  return result.output;
}

describe('#3057 B3: cmdPhaseComplete — verification staleness-check indeterminate is surfaced', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createFixture('gsd-3057-b3-phase-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test(
    'an fs failure inside the staleness check adds a warning; completion routing is unchanged',
    { skip: process.platform === 'win32' ? 'symlink creation needs privilege on Windows' : false },
    (t) => {
    const phase01Dir = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    const summaryPath = path.join(phase01Dir, '01-01-SUMMARY.md');

    // Real, on-disk fault instead of an in-process fs.statSync mock: this now
    // runs cmdPhaseComplete in a subprocess (via capturePhaseComplete), which
    // cannot see a mock installed in this process. findStaleVerificationSummary
    // (verification.cjs) calls fs.statSync on each summary file to compare
    // mtimes, and statSync follows symlinks — so pointing the summary at a
    // target that does not exist reproduces a genuine ENOENT there, degrading
    // the staleness check to {determined:false} exactly like the removed
    // injected statSync throw did. scanPhasePlans only matches summary
    // *filenames* (never stats them), so the plan-coverage gate still sees
    // the summary as present.
    fs.unlinkSync(summaryPath);
    fs.symlinkSync(path.join(phase01Dir, '.does-not-exist'), summaryPath);

    const output = JSON.parse(capturePhaseComplete(t, tmpDir, '1'));

    // Pre-existing no-throw fail-open routing is UNCHANGED: the phase still
    // completes exactly as it would have before #3057 B3.
    assert.strictEqual(output.completed_phase, '1');
    assert.ok(Array.isArray(output.warnings), 'result must carry a warnings array');
    assert.strictEqual(
      output.verification_stale_check_indeterminate,
      true,
      `result must surface the indeterminate staleness check as a typed field; got ${JSON.stringify(output.warnings)}`,
    );
    assert.strictEqual(output.has_warnings, true);
    },
  );

  test(
    'a BLOCKED completion (status=human_needed) with an indeterminate staleness check still blocks, but the error note says so',
    { skip: process.platform === 'win32' ? 'symlink creation needs privilege on Windows' : false },
    () => {
    const phase02Dir = path.join(tmpDir, '.planning', 'phases', '02-api');
    fs.writeFileSync(path.join(phase02Dir, '02-01-PLAN.md'), '# Plan\nDo the work.\n');
    fs.writeFileSync(path.join(phase02Dir, '02-VERIFICATION.md'), [
      '---',
      'status: human_needed',
      '---',
      '',
      '# Verification',
      '',
    ].join('\n'));

    // Real, on-disk fault — see the note in the sibling test above. The
    // summary is a dangling symlink so fs.statSync (inside
    // findStaleVerificationSummary, running in the subprocess) throws ENOENT.
    const summaryPath = path.join(phase02Dir, '02-01-SUMMARY.md');
    fs.symlinkSync(path.join(phase02Dir, '.does-not-exist'), summaryPath);

    // Routing is UNCHANGED — status !== 'passed' already blocked before #3057
    // B3; the note is purely additive to the message text. Assert the fact
    // structurally (via --json-errors) rather than regexing the human-
    // readable note — CONTRIBUTING requires a typed surface alongside any
    // text a caller might otherwise only match on, and once that typed
    // surface exists the test must assert on IT, not also on the rendered
    // prose (src/phase.cts's human message wording is out of scope for this
    // test — operators read it, but the test must not lock its exact text).
    const result = runGsdTools(['--json-errors', 'phase', 'complete', '2'], tmpDir);
    assert.equal(result.success, false, 'phase complete must fail when verification is blocked');
    const errorPayload = JSON.parse(result.error);
    assert.equal(errorPayload.reason, 'phase_verification_incomplete');
    assert.equal(errorPayload.verification_stale_check_indeterminate, true);
    },
  );
});

// ─── #5789: a non-regular SUMMARY must never hang the status predicates ────
//
// Moved from tests/summary-status-blocked-3345.test.cjs: these rows need a POSIX
// filesystem (mkfifo, symlinks, /dev/zero) and spawn child processes, so they
// carry the platform signal (process-platform, win32-darwin-literal,
// symlink-keyword, spawn). Every hang row runs in a CHILD process with a hard
// timeout + SIGKILL, so on unfixed code the row fails by timing out instead of
// hanging the suite.

function tempDir(prefix) {
  return fs.mkdtempSync(join(os.tmpdir(), prefix));
}

const IS_WIN_5789 = process.platform === 'win32';
const PLAN_MODULE_5789 = require.resolve('../gsd-core/bin/lib/plan-dependency-graph.cjs');

function runChild5789(args, cwd) {
  return runNode(args, {
    cwd,
    killSignal: 'SIGKILL',
  });
}

// Calls one exported predicate on `summaryPath` in a child; returns the boolean.
function probePredicate5789(name, summaryPath) {
  const script =
    'const m = require(process.argv[1]); process.stdout.write(JSON.stringify(m[process.argv[2]](process.argv[3])));';
  const r = runChild5789(['-e', script, PLAN_MODULE_5789, name, summaryPath], os.tmpdir());
  assert.equal(r.timedOut, false, `#5789: ${name}(${summaryPath}) did not exit before the seam backstop`);
  assertSeamExit(assert, r, 0);
  return JSON.parse(r.stdout);
}

function makeFifo5789(file) {
  assertSeamExit(assert, runHook(file, [], { interpreter: 'mkfifo' }), 0, `mkfifo ${file}`);
}

function writeCliPhase5789(projectDir, { fifo }) {
  const phaseDir = join(projectDir, '.planning', 'phases', '01-test');
  fs.mkdirSync(phaseDir, { recursive: true });
  const planFm = [
    '---',
    'phase: 01-test',
    'plan: "01"',
    'type: execute',
    'wave: 1',
    'depends_on: []',
    'files_modified: []',
    'autonomous: true',
    '---',
    '# plan',
    '',
  ].join('\n');
  fs.writeFileSync(join(phaseDir, '01-01-PLAN.md'), planFm);
  if (fifo) makeFifo5789(join(phaseDir, '01-01-SUMMARY.md'));
  return phaseDir;
}

describe('#5789 FIFO SUMMARY — predicates return promptly', { skip: IS_WIN_5789 }, () => {
  test('#5789 row 1: isSummaryFileHalted on a FIFO returns false', () => {
    const dir = tempDir('gsd-5789-r1-');
    try {
      const fifo = join(dir, '01-01-SUMMARY.md');
      makeFifo5789(fifo);
      assert.equal(probePredicate5789('isSummaryFileHalted', fifo), false);
    } finally {
      cleanup(dir);
    }
  });

  test('#5789 row 2: isSummaryFileBlocked on a FIFO returns false', () => {
    const dir = tempDir('gsd-5789-r2-');
    try {
      const fifo = join(dir, '01-01-SUMMARY.md');
      makeFifo5789(fifo);
      assert.equal(probePredicate5789('isSummaryFileBlocked', fifo), false);
    } finally {
      cleanup(dir);
    }
  });

  test('#5789 row 7: symlink to /dev/zero is not read by either predicate', () => {
    if (!fs.existsSync('/dev/zero')) return;
    const dir = tempDir('gsd-5789-r7-');
    try {
      const link = join(dir, '01-01-SUMMARY.md');
      fs.symlinkSync('/dev/zero', link);
      assert.equal(probePredicate5789('isSummaryFileHalted', link), false);
      assert.equal(probePredicate5789('isSummaryFileBlocked', link), false);
    } finally {
      cleanup(dir);
    }
  });
});

describe('#5789 FIFO SUMMARY — CLI commands exit promptly', { skip: IS_WIN_5789 }, () => {
  const CLI_ROWS = [
    { row: 3, args: ['phase-plan-index', '01-test', '--json'] },
    { row: 4, args: ['init', 'execute-phase', '1'] },
    { row: 5, args: ['init', 'plan-phase', '1'] },
  ];
  for (const { row, args } of CLI_ROWS) {
    test(`#5789 row ${row}: gsd-tools ${args.slice(0, 2).join(' ')} with a FIFO SUMMARY exits`, () => {
      const project = createTempProject(`gsd-5789-cli${row}-`);
      try {
        writeCliPhase5789(project, { fifo: true });
        const r = runChild5789([TOOLS_PATH, ...args], project);
        assert.equal(r.timedOut, false, `#5789: gsd-tools ${args.join(' ')} hung on a FIFO SUMMARY`);
        assertSeamExit(assert, r, 0, `stdout: ${r.stdout}`);
      } finally {
        cleanup(project);
      }
    });
  }

  test('#5789 row 6: phase lookup (searchPhaseInDir) with a FIFO SUMMARY does not hang', () => {
    const project = createTempProject('gsd-5789-r6-');
    try {
      writeCliPhase5789(project, { fifo: true });
      const r = runChild5789([TOOLS_PATH, 'find-phase', '1'], project);
      assert.equal(r.timedOut, false, '#5789: find-phase hung on a FIFO SUMMARY');
      assertSeamExit(assert, r, 0, `stdout: ${r.stdout}`);
      let found;
      assert.doesNotThrow(() => { found = JSON.parse(r.stdout); }, `#5789: find-phase stdout must be JSON, got: ${r.stdout}`);
      assert.equal(found.found, true, `#5789: find-phase must locate the fixture phase, got: ${r.stdout}`);
      assert.match(found.directory, /(^|\/)01-test$/, `#5789: find-phase must resolve to 01-test, got: ${found.directory}`);
    } finally {
      cleanup(project);
    }
  });
});

describe('#5789 symlinked SUMMARY behaviour', () => {
  test('#5789 row 12: symlink to a regular halted file is still followed', { skip: IS_WIN_5789 }, () => {
    const dir = tempDir('gsd-5789-r12-');
    try {
      const target = join(dir, '01-01-SUMMARY.md');
      fs.writeFileSync(target, '---\nstatus: halted\n---\n\n# Summary\n');
      const link = join(dir, '01-02-SUMMARY.md');
      fs.symlinkSync(target, link);
      assert.equal(probePredicate5789('isSummaryFileHalted', link), true);
    } finally {
      cleanup(dir);
    }
  });
});

describe('#5789 parity — unreadable input classes treated the same way by both predicates', () => {
  const INPUT_CLASSES = [
    { id: 'dev-zero-symlink', make: (dir) => { const f = join(dir, 's.md'); fs.symlinkSync('/dev/zero', f); return f; }, halted: false, blocked: false, posix: true },
    // Each predicate runs in a child with a hard timeout + SIGKILL
    // (probePredicate5789), so a FIFO that blocks the open cannot hang the suite.
    { id: 'fifo', make: (dir) => { const f = join(dir, 's.md'); makeFifo5789(f); return f; }, halted: false, blocked: false, posix: true },
  ];
  for (const cls of INPUT_CLASSES) {
    test(`#5789 parity: ${cls.id} — halted and blocked agree on whether the file is read`, { skip: cls.posix && IS_WIN_5789 }, () => {
      const dir = tempDir(`gsd-5789-par-${cls.id}-`);
      try {
        const f = cls.make(dir);
        const halted = probePredicate5789('isSummaryFileHalted', f);
        const blocked = probePredicate5789('isSummaryFileBlocked', f);
        assert.equal(halted, cls.halted, `#5789 parity: ${cls.id} isSummaryFileHalted`);
        assert.equal(blocked, cls.blocked, `#5789 parity: ${cls.id} isSummaryFileBlocked`);
      } finally {
        cleanup(dir);
      }
    });
  }
});

// #6643 r9: a renumbering destination occupied by a dangling symlink is occupied (`existsSync` follows the link and
// calls it free). Symlink creation needs privilege on Windows, so this lives in the platform file (symlink-keyword).
describe('phase remove renumbering destination held by a dangling symlink (#6643)', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  const phasesPath = (...p) => path.join(tmpDir, '.planning', 'phases', ...p);
  const roadmapPath = () => path.join(tmpDir, '.planning', 'ROADMAP.md');
  const writeRoadmap = (ids) => {
    const lines = ['# Roadmap', '', '## Phases', '', ...ids.map((id) => `- [ ] **Phase ${id}: N${id}**`), '', '## Phase Details', ''];
    for (const id of ids) lines.push(`### Phase ${id}: N${id}`, `**Goal**: g${id}`, '');
    lines.push('## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', ...ids.map((id) => `| ${id}. N${id} | 0/1 | Planned | - |`), '');
    fs.writeFileSync(roadmapPath(), lines.join('\n'));
  };

  for (const [label, dirs, ids, arg, link, kept] of [
    ['integer', ['01-a', '02-b', '03-c'], ['1', '2', '3'], '1', '01-b', ['01-a', '01-b', '02-b', '03-c']],
    ['decimal', ['05-x', '05.1-w', '05.2-y'], ['5', '5.1', '5.2'], '5.1', '05.1-y', ['05-x', '05.1-w', '05.1-y', '05.2-y']],
  ]) {
    test(`#6643: a dangling symlink at the ${label} renumbering destination ${link} refuses with ROADMAP.md, STATE.md and the directories untouched`, {
      skip: process.platform === 'win32' ? 'symlink creation needs privilege on Windows' : false,
    }, () => {
      for (const dir of dirs) {
        fs.mkdirSync(phasesPath(dir), { recursive: true });
        fs.writeFileSync(phasesPath(dir, `${dir.split('-')[0]}-01-PLAN.md`), '# Plan');
      }
      fs.symlinkSync(path.join(tmpDir, 'no-such-target'), phasesPath(link));
      writeRoadmap(ids);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      fs.writeFileSync(statePath, '# State\n\n**Current Phase:** 1\n');
      const roadmapBefore = fs.readFileSync(roadmapPath(), 'utf8');
      const stateBefore = fs.readFileSync(statePath, 'utf8');
      const result = runGsdTools(`phase remove ${arg} --force`, tmpDir);
      assert.equal(result.success, false);
      assert.ok(result.error.includes(`${link} already exists`), result.error);
      assert.deepEqual(fs.readdirSync(phasesPath()).sort(), kept, 'nothing was deleted or moved');
      assert.ok(fs.lstatSync(phasesPath(link)).isSymbolicLink(), 'the symlink is still there');
      assert.equal(fs.readFileSync(roadmapPath(), 'utf8'), roadmapBefore);
      assert.equal(fs.readFileSync(statePath, 'utf8'), stateBefore);
    });
  }
});

// #6643 r10: the FILE destination (not the directory) held by a dangling symlink, and a displacement name held by one.
describe('phase remove renumbering a file whose destination is a dangling symlink (#6643)', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  const phasesPath = (...p) => path.join(tmpDir, '.planning', 'phases', ...p);
  const writeRoadmap = (ids) => {
    const lines = ['# Roadmap', '', '## Phases', '', ...ids.map((id) => `- [ ] **Phase ${id}: N${id}**`), '', '## Phase Details', ''];
    for (const id of ids) lines.push(`### Phase ${id}: N${id}`, `**Goal**: g${id}`, '');
    lines.push('## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', ...ids.map((id) => `| ${id}. N${id} | 0/1 | Planned | - |`), '');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), lines.join('\n'));
  };

  for (const [label, dirs, ids, arg, movedDir, from, to] of [
    ['integer', ['01-a', '02-b'], ['1', '2'], '1', '01-b', '02-01-PLAN.md', '01-01-PLAN.md'],
    ['decimal', ['05-a', '05.1-a', '05.2-b'], ['5', '5.1', '5.2'], '5.1', '05.1-b', '05.2-01-PLAN.md', '05.1-01-PLAN.md'],
  ]) {
    for (const [variant, taken] of [['free', []], ['occupied', ['.orphaned']]]) {
      test(`#6643: ${label} rename onto a dangling symlink ${to} moves the symlink aside to the ${variant === 'free' ? '.orphaned' : '.orphaned.2'} name, never overwrites it`, {
        skip: process.platform === 'win32' ? 'symlink creation needs privilege on Windows' : false,
      }, () => {
        for (const dir of dirs) fs.mkdirSync(phasesPath(dir), { recursive: true });
        const holder = dirs[dirs.length - 1];
        fs.writeFileSync(phasesPath(holder, from), '# the phase plan');
        const missing = path.join(tmpDir, 'no-such-target');
        fs.symlinkSync(missing, phasesPath(holder, to));
        for (const suffix of taken) fs.symlinkSync(missing, phasesPath(holder, `${to}${suffix}`));
        writeRoadmap(ids);
        const result = runGsdTools(`phase remove ${arg} --force`, tmpDir);
        assert.equal(result.success, true, result.error);
        const moved = phasesPath(movedDir);
        assert.equal(fs.readFileSync(path.join(moved, to), 'utf8'), '# the phase plan', 'the phase artifact took the canonical name');
        const aside = path.join(moved, variant === 'free' ? `${to}.orphaned` : `${to}.orphaned.2`);
        assert.ok(fs.lstatSync(aside).isSymbolicLink(), 'the displaced dangling symlink is kept, not overwritten');
        if (variant === 'occupied') assert.ok(fs.lstatSync(path.join(moved, `${to}.orphaned`)).isSymbolicLink(), 'the symlink already at .orphaned is untouched');
      });
    }
  }
});

describe('phase remove: summary files stop the delete (#7521)', () => {
  let tmpDir;
  let planning;
  let phaseDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(
      path.join(planning, 'ROADMAP.md'),
      '# Roadmap\n### Phase 1: Alpha\n**Goal:** a\n### Phase 2: Beta\n**Goal:** b\n'
    );
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\nPhase: 1 of 2\n');
    fs.mkdirSync(path.join(planning, 'phases', '01-alpha'), { recursive: true });
    phaseDir = path.join(planning, 'phases', '02-beta');
    fs.mkdirSync(path.join(phaseDir), { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Every entry under `dir`, with the bytes of each file and the target of each link. */
  function snapshot(dir = planning, prefix = '') {
    return fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => {
        const full = path.join(dir, entry.name);
        const name = `${prefix}${entry.name}`;
        if (entry.isSymbolicLink()) return [[name, `link:${fs.readlinkSync(full)}`]];
        if (entry.isDirectory()) return [[`${name}/`, ''], ...snapshot(full, `${name}/`)];
        return [[name, fs.readFileSync(full, 'base64')]];
      });
  }

  function assertRefused(args) {
    const before = snapshot();
    const result = runGsdTools(args, tmpDir);
    assert.ok(!result.success, `should refuse, got: ${result.output}`);
    assert.deepStrictEqual(snapshot(), before, 'a refusal must write nothing');
    return result.error.trim();
  }

  function writePlansFile(name) {
    fs.mkdirSync(path.join(phaseDir, 'plans'), { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'plans', name), 'done\n');
  }

  test('a line break in a name does not hide the summary', {
    skip: process.platform === 'win32' && 'Windows cannot create a file name with a line break',
  }, () => {
    writePlansFile('SUMMARY\nx.md');
    const error = assertRefused('phase remove 2');
    assert.ok(error.includes('Phase 2: files with "summary" in their name may record finished work: "plans/SUMMARY?x.md".'), error);
  });

  test('a removal that finishes while a second one waits for the lock is not repeated on the next phase', () => {
    fs.appendFileSync(path.join(planning, 'ROADMAP.md'), '### Phase 3: Gamma\n**Goal:** c\n');
    fs.writeFileSync(path.join(phaseDir, '02-01-PLAN.md'), '# Plan\n');
    fs.mkdirSync(path.join(planning, 'phases', '03-gamma'));
    const preload = path.join(tmpDir, 'first-wins-preload.cjs');
    const marker = path.join(tmpDir, 'first-ran');
    // The first removal runs just before the second takes the lock: at the link onto `.planning/.lock`,
    // or, where links do not work, at the create of it.
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const { spawnSync } = require('node:child_process');",
      'let ran = false;',
      'const firstRuns = (target) => {',
      "  if (ran || !/[\\\\/]\\.planning[\\\\/]\\.lock$/.test(String(target))) return;",
      '  ran = true;',
      `  const first = spawnSync(process.execPath, [${JSON.stringify(TOOLS_PATH)}, 'phase', 'remove', '2'], { cwd: process.cwd() });`,
      '  if (first.status !== 0) process.exit(98);',
      `  fs.writeFileSync(${JSON.stringify(marker)}, '');`,
      '};',
      'const { linkSync, openSync } = fs;',
      'fs.linkSync = function (from, to) { firstRuns(to); return linkSync.call(fs, from, to); };',
      "fs.openSync = function (p, flags, ...rest) { if (flags === 'wx') firstRuns(p); return openSync.call(fs, p, flags, ...rest); };",
      '',
    ].join('\n'));
    const second = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.ok(fs.existsSync(marker), `the first removal did not run: ${second.stderr}`);
    assert.notStrictEqual(second.exitCode, 0, second.stdout);
    assert.ok(second.stderr.includes('another command changed the phases after this one was started. Nothing was changed.'), second.stderr);
    assert.ok(fs.existsSync(path.join(planning, 'phases', '02-gamma')), second.stderr);
  });

  test('a set-aside folder that is a link is said to be one, and nothing below it is named', () => {
    const elsewhere = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, '02-01-SUMMARY.md'), 'kept\n');
    fs.symlinkSync(elsewhere, path.join(planning, '.removing-02-beta'), 'junction');
    const error = assertRefused('phase remove 2');
    assert.ok(error.includes('".planning/.removing-02-beta" is a link.'), error);
    assert.ok(!error.includes('SUMMARY'), error);
  });

  test('a quote in a name does not end the quotation', {
    skip: process.platform === 'win32' && 'Windows cannot create a file name with a quote',
  }, () => {
    writePlansFile('SUMMARY".md');
    const error = assertRefused('phase remove 2');
    assert.ok(error.includes(JSON.stringify('plans/SUMMARY".md')), error);
  });

  test('refuses when plans is a link that leads nowhere, and --force removes only the link', () => {
    const target = path.join(tmpDir, 'gone');
    fs.symlinkSync(target, path.join(phaseDir, 'plans'), 'junction');
    const error = assertRefused('phase remove 2');
    assert.ok(error.includes('".planning/phases/02-beta/plans" is a link that leads nowhere'), error);
    assert.ok(error.includes('use --force'), error);
    const forced = runGsdTools('phase remove 2 --force', tmpDir);
    assert.ok(forced.success, forced.error);
    assert.ok(!fs.existsSync(phaseDir));
    assert.ok(!fs.existsSync(target));
  });

  const bracketProject = () => {
    fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify({ project_code: 'CK', phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v2.0\n---\n\n# State\n');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'),
      '# Roadmap\n\n## [CK.02] v2.0 — Current\n\n### [CK.02] 01: One\n**Goal:** a\n\n### [CK.02] 02: Two\n**Goal:** b\n');
  };
  const milestoneProject = () => {
    fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n### Phase 1-02: Beta\n**Goal:** b\n');
  };

  for (const [label, dir, arg, setup] of [
    ['legacy', '02-beta', '2', () => {}],
    ['milestone-prefixed', '01-02-beta', '1-02', milestoneProject],
    ['bracket', 'CK.02-02-two', '2', bracketProject],
  ]) {
    for (const [kind, exists] of [['a folder', true], ['nothing', false]]) {
      test(`refuses with and without --force when the ${label} phase folder is a link to ${kind}`, () => {
        setup();
        cleanup(phaseDir);
        const target = path.join(tmpDir, 'elsewhere');
        if (exists) {
          fs.mkdirSync(target);
          fs.writeFileSync(path.join(target, '02-01-SUMMARY.md'), 'done\n');
        }
        const link = path.join(planning, 'phases', dir);
        fs.symlinkSync(target, link, 'junction');
        const error = assertRefused(`phase remove ${arg}`);
        assert.strictEqual(assertRefused(`phase remove ${arg} --force`), error);
        assert.ok(error.includes(`".planning/phases/${dir}" is a link`), error);
        assert.ok(error.includes('Remove the link by hand, then retry.'), error);
        assert.ok(!error.includes('--force'), error);
        assert.ok(fs.lstatSync(link).isSymbolicLink());
        if (exists) assert.deepStrictEqual(snapshot(target), [['02-01-SUMMARY.md', Buffer.from('done\n').toString('base64')]]);
        else assert.ok(!fs.existsSync(target));
      });
    }
  }

  test('a link below the phase folder is removed as a link and not listed', () => {
    const target = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'notes.md'), 'kept\n');
    fs.mkdirSync(path.join(phaseDir, 'research'));
    fs.symlinkSync(target, path.join(phaseDir, 'research', 'linked'), 'junction');
    const listed = path.join('.planning', 'phases', '02-beta', 'research', 'linked');
    const preload = writeMethodFailurePreload(tmpDir, 'readdirSync', listed, 'EACCES');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.ok(!fs.existsSync(phaseDir));
    assert.strictEqual(fs.readFileSync(path.join(target, 'notes.md'), 'utf8'), 'kept\n');
  });

  const laterRoadmap = (ids) => {
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'),
      `# Roadmap\n${ids.map((id) => `### Phase ${id}: N${id}\n**Goal:** g\n`).join('')}`);
  };
  const laterBracket = () => {
    // The legacy `02-beta` every test here starts with is refused before the later folders are looked at.
    cleanup(phaseDir);
    bracketProject();
    fs.appendFileSync(path.join(planning, 'ROADMAP.md'), '\n### [CK.02] 03: Three\n**Goal:** c\n');
  };

  for (const [label, dirs, linkDir, arg, setup] of [
    ['integer', ['01-alpha', '02-beta'], '03-gamma', '2', () => laterRoadmap(['1', '2', '3'])],
    ['decimal', ['05-alpha', '05.1-beta'], '05.2-gamma', '5.1', () => laterRoadmap(['5', '5.1', '5.2'])],
    ['bracket', ['CK.02-01-one', 'CK.02-02-two'], 'CK.02-03-three', '2', laterBracket],
  ]) {
    for (const [kind, exists] of [['a folder', true], ['nothing', false]]) {
      test(`refuses with and without --force when a later ${label} phase that would be renumbered is a link to ${kind}`, () => {
        setup();
        for (const dir of dirs) fs.mkdirSync(path.join(planning, 'phases', dir), { recursive: true });
        const target = path.join(tmpDir, 'elsewhere');
        if (exists) fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(planning, 'phases', linkDir), 'junction');
        const error = assertRefused(`phase remove ${arg}`);
        assert.strictEqual(assertRefused(`phase remove ${arg} --force`), error);
        assert.ok(error.includes(`".planning/phases/${linkDir}"`), error);
        assert.ok(error.includes('by hand, then retry.'), error);
        assert.ok(!error.includes('--force'), error);
      });
    }
  }

  for (const [label, linkDir, arg, setup] of [
    ['an earlier phase is a link', '00-gamma', '2', () => laterRoadmap(['1', '2'])],
    ['a milestone-prefixed removal renumbers nothing', '01-03-gamma', '1-02', milestoneProject],
  ]) {
    test(`removes the phase when ${label}`, () => {
      setup();
      const phase = arg === '2' ? '02-beta' : '01-02-beta';
      fs.mkdirSync(path.join(planning, 'phases', phase), { recursive: true });
      fs.symlinkSync(path.join(tmpDir, 'gone'), path.join(planning, 'phases', linkDir), 'junction');
      const result = runGsdTools(`phase remove ${arg}`, tmpDir);
      assert.ok(result.success, result.error);
      assert.strictEqual(JSON.parse(result.output).directory_deleted, phase);
    });
  }

  test('refuses with and without --force when .planning/phases is a link that leads nowhere', () => {
    cleanup(path.join(planning, 'phases'));
    fs.symlinkSync(path.join(tmpDir, 'gone'), path.join(planning, 'phases'), 'junction');
    const error = assertRefused('phase remove 2');
    assert.strictEqual(assertRefused('phase remove 2 --force'), error);
    assert.ok(error.includes('".planning/phases" is a link that leads nowhere'), error);
  });

  test('a link to a file among the later phases does not stop the removal', {
    skip: process.platform === 'win32' && 'a file symlink needs privilege on Windows',
  }, () => {
    laterRoadmap(['1', '2', '3']);
    fs.writeFileSync(path.join(tmpDir, 'note.txt'), 'kept\n');
    fs.symlinkSync(path.join(tmpDir, 'note.txt'), path.join(planning, 'phases', '03-gamma'));
    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, result.error);
    assert.ok(fs.lstatSync(path.join(planning, 'phases', '03-gamma')).isSymbolicLink());
  });

  for (const file of ['STATE.md', 'ROADMAP.md']) {
    test(`refuses when ${file} is a FIFO`, { skip: process.platform === 'win32' && 'Windows has no mkfifo' }, () => {
      const target = path.join(planning, file);
      cleanup(target);
      assertSeamExit(assert, runHook(target, [], { interpreter: 'mkfifo' }));
      // Nothing may open the FIFO: a reader would block on it, so no snapshot of the tree is taken here.
      const result = runGsdTools('phase remove 2', tmpDir);
      assert.ok(!result.success, result.output);
      assert.ok(result.error.includes(`".planning/${file}" is not a regular file. Nothing was changed.`), result.error);
      assert.ok(fs.existsSync(phaseDir));
    });
  }

  // The facts about an unfinished removal read ROADMAP.md and its copy: a regular file only, so neither a
  // FIFO nor a device can hold the command.
  const noLinks = process.platform === 'win32' && 'Windows has no mkfifo, and a file symlink needs privilege';
  const UNREAD = 'is the copy that removal made of ROADMAP.md, and it cannot be read.';
  const fifo = (target) => assertSeamExit(assert, runHook(target, [], { interpreter: 'mkfifo' }));
  const leaveRemoval = (makeCopy) => {
    const before = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(planning, 'ROADMAP.md'))).digest('hex');
    fs.writeFileSync(path.join(planning, '.removing-record.json'),
      JSON.stringify({ version: 1, phase: '2', title: 'Beta', renames: [], before }));
    makeCopy(path.join(planning, '.removing-ROADMAP.md'));
  };
  /** What both commands say about the removal. Neither a snapshot nor anything else here may open a FIFO. */
  const assertBothSay = (text) => {
    const refused = runGsdTools('phase remove 2', tmpDir);
    assert.ok(!refused.success, refused.output);
    assert.ok(refused.error.includes(text), refused.error);
    const health = runGsdTools('validate health', tmpDir);
    assert.ok(health.success, health.error);
    assert.ok(health.output.includes(JSON.stringify(text).slice(1, -1)), health.output);
  };

  for (const [kind, makeCopy] of [
    ['a FIFO', fifo],
    ['a link to a device that never ends', (copy) => fs.symlinkSync('/dev/zero', copy)],
    ['a link to a regular file', (copy) => fs.symlinkSync(path.join(planning, 'ROADMAP.md'), copy)],
  ]) {
    test(`a ROADMAP.md copy that is ${kind} is not read`, { skip: noLinks }, () => {
      leaveRemoval(makeCopy);
      assertBothSay(`".planning/.removing-ROADMAP.md" ${UNREAD}`);
    });
  }

  test('a linked ROADMAP.md is read for the facts about an unfinished removal', { skip: noLinks }, () => {
    const roadmap = path.join(planning, 'ROADMAP.md');
    const real = path.join(tmpDir, 'real-roadmap.md');
    fs.renameSync(roadmap, real);
    fs.symlinkSync(real, roadmap);
    leaveRemoval((copy) => fs.copyFileSync(real, copy));
    assertBothSay('ROADMAP.md is the text from before that removal.');
  });

  /**
   * Fails the STATE.md write, which comes after ROADMAP.md was rewritten. The write is a temporary file
   * renamed onto STATE.md, so the rename's destination is matched, not its source.
   */
  const failStateWrite = () => {
    const preload = path.join(tmpDir, 'fail-state-write-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      `  if (String(b).endsWith(${JSON.stringify(path.join('.planning', 'STATE.md'))})) {`,
      "    throw Object.assign(new Error('EIO: simulated failure'), { code: 'EIO' });",
      '  }',
      '  return real.call(fs, a, b);',
      '};',
      '',
    ].join('\n'));
    return preload;
  };

  test('an undone removal keeps a linked ROADMAP.md a link', {
    skip: process.platform === 'win32' && 'a file symlink needs privilege on Windows',
  }, () => {
    const roadmap = path.join(planning, 'ROADMAP.md');
    const real = path.join(tmpDir, 'real-roadmap.md');
    fs.renameSync(roadmap, real);
    fs.symlinkSync(real, roadmap);
    const before = fs.readFileSync(real, 'utf8');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload: failStateWrite() });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(result.stderr.includes('Nothing was changed.'), result.stderr);
    assert.ok(fs.lstatSync(roadmap).isSymbolicLink(), 'ROADMAP.md is still a link');
    assert.strictEqual(fs.readlinkSync(roadmap), real);
    assert.strictEqual(fs.readFileSync(real, 'utf8'), before);
  });

  test('an undone removal keeps the mode of a read-only ROADMAP.md', {
    skip: process.platform === 'win32' && 'Windows cannot rename over a read-only file',
  }, () => {
    const roadmap = path.join(planning, 'ROADMAP.md');
    const before = fs.readFileSync(roadmap, 'utf8');
    fs.chmodSync(roadmap, 0o444);
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload: failStateWrite() });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(result.stderr.includes('Nothing was changed.'), result.stderr);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(roadmap).mode & 0o777, 0o444);
    assert.strictEqual(fs.readFileSync(roadmap, 'utf8'), before);
  });

  test('an exclude entry keeps a trailing space', { skip: process.platform === 'win32' && 'Windows drops a trailing space' }, () => {
    assertSeamExit(assert, runGit(['init', '-q'], { cwd: tmpDir }));
    const { excludeFromGit } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
    for (const name of ['left ', 'left']) fs.writeFileSync(path.join(tmpDir, name), 'x\n');
    assert.strictEqual(excludeFromGit(tmpDir, 'left '), true);
    const listed = runGit(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: tmpDir });
    assertSeamExit(assert, listed);
    const offered = listed.stdout.split('\0');
    assert.ok(!offered.includes('left '), offered.join('|'));
    assert.ok(offered.includes('left'), offered.join('|'));
  });
});
