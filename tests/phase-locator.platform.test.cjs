'use strict';

/**
 * Platform-dependent (symlink) tests for the #6746 symlinked-`phases/` containment, kept in
 * their own file apart from tests/phase-locator.test.cjs because every describe below
 * creates real symlinks, which needs privilege on Windows (the win32 skip, WIN32_SKIP).
 * Each describe is skipped there:
 * - "listMilestoneSymlinkedPhaseDirs: symlinked phase-directory entries (#6746)"
 * - "phaseDirectoryOptions: the escaped-root marker skip is opt-in (#6746)"
 * - "find-phase, phase-plan-index and roadmap analyze ignore the escaped-root skip (#6746)"
 * - "planning inspect opens no file outside the planning directory (#6746)"
 * - "links in the phase history that estimate-calibrate reads (#7208)"
 *
 * The #7392 describe needs file names holding a control character, which Windows cannot create; the
 * #7392 test after it creates a link and is skipped there too.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const phaseLocator = require('../gsd-core/bin/lib/phase-locator.cjs');
const planningSnapshot = require('../gsd-core/bin/lib/planning-snapshot.cjs');
const planningInspect = require('../gsd-core/bin/lib/planning-inspect.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { runGsdTools, runGsdToolsCaptured, createTempProject, createTempDir, cleanup } = require('./helpers.cjs');

// Symlink creation needs privilege on Windows; the symlinked-phases fixtures are skipped there.
const WIN32_SKIP = process.platform === 'win32' ? 'symlink creation needs privilege on Windows' : false;

// ─── listMilestoneSymlinkedPhaseDirs (#6746) ──────────────────────────────────

describe('listMilestoneSymlinkedPhaseDirs: symlinked phase-directory entries (#6746)', { skip: WIN32_SKIP }, () => {
  let tmpDir;
  let phasesDir;
  let linksSupported;
  beforeEach(() => {
    tmpDir = createTempProject('gsd-6746-sym-');
    phasesDir = path.join(tmpDir, '.planning', 'phases');
    const elsewhere = path.join(tmpDir, 'elsewhere');
    fs.mkdirSync(path.join(phasesDir, '01-real'), { recursive: true });
    fs.mkdirSync(path.join(elsewhere, '02-link'), { recursive: true });
    fs.writeFileSync(path.join(elsewhere, 'target.md'), 'x');
    fs.mkdirSync(path.join(elsewhere, '999-icebox'), { recursive: true });
    fs.writeFileSync(path.join(phasesDir, 'README.md'), 'x');
    try {
      fs.symlinkSync(path.join(elsewhere, '02-link'), path.join(phasesDir, '02-link'));
      fs.symlinkSync(path.join(tmpDir, 'gone'), path.join(phasesDir, '03-dangling'));
      fs.symlinkSync(path.join(elsewhere, 'target.md'), path.join(phasesDir, '04-file'));
      fs.symlinkSync(path.join(elsewhere, '999-icebox'), path.join(phasesDir, '999-icebox'));
      linksSupported = true;
    } catch {
      linksSupported = false;
    }
  });
  afterEach(() => { if (tmpDir) { cleanup(tmpDir); tmpDir = null; } });

  test('names every link by its own entry type (directory, dangling, file target), not sentinels by default', (t) => {
    if (!linksSupported) return t.skip('symlink creation unsupported');
    const result = phaseLocator.listMilestoneSymlinkedPhaseDirs(phasesDir);
    assert.deepEqual(result, { value: ['02-link', '03-dangling', '04-file'], scope: 'complete' });
  });

  test('includeSentinels: true also names a symlinked sentinel, as listAllPhaseDirs does for a real one', (t) => {
    if (!linksSupported) return t.skip('symlink creation unsupported');
    assert.deepEqual(
      phaseLocator.listMilestoneSymlinkedPhaseDirs(phasesDir, { includeSentinels: true }),
      { value: ['02-link', '03-dangling', '04-file', '999-icebox'], scope: 'complete' },
    );
    assert.deepEqual(
      phaseLocator.listMilestoneSymlinkedPhaseDirs(phasesDir, { includeSentinels: false }),
      { value: ['02-link', '03-dangling', '04-file'], scope: 'complete' },
    );
  });

  test('the answer does not depend on the link target: file or directory, inside or outside the root', (t) => {
    if (!linksSupported) return t.skip('symlink creation unsupported');
    const root = path.join(tmpDir, 'targets');
    const inDir = path.join(tmpDir, '.planning', '_in-dir');
    const inFile = path.join(tmpDir, '.planning', '_in-file');
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(inFile, 'x');
    fs.mkdirSync(root, { recursive: true });
    const outFile = path.join(root, 'out-file');
    fs.writeFileSync(outFile, 'x');
    const kinds = { inDir, inFile, outDir: root, outFile };
    const lists = Object.entries(kinds).map(([kind, target]) => {
      const dir = path.join(tmpDir, `probe-${kind}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(target, path.join(dir, '03-probe'));
      return phaseLocator.listMilestoneSymlinkedPhaseDirs(dir);
    });
    for (const list of lists) assert.deepEqual(list, { value: ['03-probe'], scope: 'complete' });
  });

  test('existing enumerators are unchanged by the links and disjoint from the symlinked list', (t) => {
    if (!linksSupported) return t.skip('symlink creation unsupported');
    assert.deepEqual(phaseLocator.listMilestonePhaseDirs(phasesDir), { value: ['01-real'], scope: 'complete' });
    assert.deepEqual(
      phaseLocator.listAllPhaseDirs(phasesDir, { includeSentinels: true }),
      { value: ['01-real'], scope: 'complete' },
    );
    assert.deepEqual(
      phaseLocator.listAllPhaseDirs(phasesDir, { includeSentinels: false }),
      { value: ['01-real'], scope: 'complete' },
    );
  });

  test('an absent phases directory is a real empty, as for listMilestonePhaseDirs', () => {
    const absent = path.join(tmpDir, 'nope');
    assert.deepEqual(phaseLocator.listMilestoneSymlinkedPhaseDirs(absent), { value: [], scope: 'complete' });
    assert.deepEqual(phaseLocator.listMilestonePhaseDirs(absent), { value: [], scope: 'complete' });
  });

  test('a directory with no links reports an empty list', () => {
    const plain = path.join(tmpDir, 'plain');
    fs.mkdirSync(path.join(plain, '01-a'), { recursive: true });
    assert.deepEqual(phaseLocator.listMilestoneSymlinkedPhaseDirs(plain), { value: [], scope: 'complete' });
  });

  test('a directoryContext the caller already built is used instead of building another', (t) => {
    // Custom naming, `SETUP` declared; the link `SETUP-thing` is in the window
    // under the default context. A supplied context that owns it as `OTHER`
    // takes it out, so the result can only come from the supplied one.
    const project = path.join(tmpDir, 'reuse');
    const phases = path.join(project, '.planning', 'phases');
    fs.mkdirSync(path.join(project, 'elsewhere', 'x'), { recursive: true });
    fs.mkdirSync(phases, { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
    fs.writeFileSync(path.join(project, '.planning', 'STATE.md'), ['---', "gsd_state_version: '1.0'", 'status: executing', 'milestone: v1.0', '---', ''].join('\n'));
    fs.writeFileSync(
      path.join(project, '.planning', 'ROADMAP.md'),
      ['## v1.0 Current', '', '## Phases', '', '- [ ] **Phase SETUP: Setup** - stub', '', '### Phase SETUP: Setup', '', 'a', ''].join('\n'),
    );
    try {
      fs.symlinkSync(path.join(project, 'elsewhere', 'x'), path.join(phases, 'SETUP-thing'));
    } catch {
      return t.skip('symlink creation unsupported');
    }
    const ctx = resolveProjectContext(project);
    const built = phaseLocator.phaseDirectoryOptions(ctx);
    assert.deepEqual(phaseLocator.listMilestoneSymlinkedPhaseDirs(phases, { ctx }), { value: ['SETUP-thing'], scope: 'complete' });
    assert.deepEqual(phaseLocator.listMilestoneSymlinkedPhaseDirs(phases, { ctx, directoryContext: built }), { value: ['SETUP-thing'], scope: 'complete' });
    const owned = { ...built, directoryIds: { 'SETUP-thing': 'OTHER' }, directoryIdsByRoot: { [phases]: { 'SETUP-thing': 'OTHER' } }, unmarkedDirectories: [], knownIds: ['OTHER'] };
    assert.deepEqual(phaseLocator.listMilestoneSymlinkedPhaseDirs(phases, { ctx, directoryContext: owned }), { value: [], scope: 'complete' });
  });
});

// ─── fixtures: a `.planning/phases` that is, or is not, a symlink outside `.planning/` ─

const PHASE_STATE = ['---', "gsd_state_version: '1.0'", 'status: executing', 'milestone: v1.0', '---', ''].join('\n');
const PLAN_DOC = ['---', 'wave: 1', '---', '', '<objective>', 'x', '</objective>', ''].join('\n');
const SUMMARY_DOC = ['---', 'status: complete', '---', ''].join('\n');
const VERIFICATION_DOC = ['---', 'status: passed', '---', ''].join('\n');

const CUSTOM_ROADMAP = [
  '## v1.0 Current', '', '## Phases', '',
  '- [ ] **Phase SETUP: Setup** - stub',
  '- [ ] **Phase SETUP-2: Setup two** - stub',
  '', '### Phase SETUP: Setup', '', 'a', '', '### Phase SETUP-2: Setup two', '', 'b', '',
].join('\n');
const NUMERIC_ROADMAP = [
  '## v1.0 Current', '', '## Phases', '', '- [ ] **Phase 1: Foo** - stub', '', '### Phase 1: Foo', '', 'Ship foo.', '',
].join('\n');

function writeText(abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

/**
 * One project, custom or numeric naming. `escaped` makes `.planning/phases` a
 * symlink to a directory outside `.planning/` that holds the phase directory
 * (a plan, a summary and a verification report, and for custom naming a
 * `.phase-id` marker `SETUP` on the directory `SETUP-2-thing`, which the
 * roadmap would otherwise map to a different phase than its name). Returns
 * `null` after `t.skip` when symlinks cannot be created.
 */
function buildProject(t, { naming, escaped, roadmap }) {
  const tmpDir = createTempProject('gsd-6746-fx-');
  t.after(() => cleanup(tmpDir));
  const planning = path.join(tmpDir, '.planning');
  const custom = naming === 'custom';
  if (custom) writeText(path.join(planning, 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
  writeText(path.join(planning, 'STATE.md'), PHASE_STATE);
  writeText(path.join(planning, 'ROADMAP.md'), roadmap ?? (custom ? CUSTOM_ROADMAP : NUMERIC_ROADMAP));
  const phasesLink = path.join(planning, 'phases');
  let externalDir = null;
  let phasesRoot = phasesLink;
  if (escaped) {
    externalDir = createTempDir('gsd-6746-fx-out-');
    t.after(() => cleanup(externalDir));
    phasesRoot = externalDir;
  }
  const dirName = custom ? 'SETUP-2-thing' : '01-foo';
  const prefix = custom ? 'SETUP' : '01';
  const phaseDir = path.join(phasesRoot, dirName);
  writeText(path.join(phaseDir, `${prefix}-01-PLAN.md`), PLAN_DOC);
  writeText(path.join(phaseDir, `${prefix}-01-SUMMARY.md`), SUMMARY_DOC);
  writeText(path.join(phaseDir, `${prefix}-VERIFICATION.md`), VERIFICATION_DOC);
  if (custom) writeText(path.join(phaseDir, '.phase-id'), 'SETUP\n');
  // A `.git` pointer file in the outside phase directory: resolving a project
  // context from that directory would open it and start git with that cwd.
  if (escaped) writeText(path.join(phaseDir, '.git'), `gitdir: ${path.join(phasesRoot, 'gitdir-target')}\n`);
  if (escaped) {
    fs.rmdirSync(phasesLink);
    try {
      fs.symlinkSync(externalDir, phasesLink);
    } catch {
      t.skip('symlink creation unsupported on this platform/privilege');
      return null;
    }
  }
  return { tmpDir, externalDir, planning };
}

// ─── phaseDirectoryOptions: opt-in marker skip (#6746) ────────────────────────

describe('phaseDirectoryOptions: the escaped-root marker skip is opt-in (#6746)', { skip: WIN32_SKIP }, () => {
  test('without the option an outside marker is read; with it the directory is unmarked', (t) => {
    const project = buildProject(t, { naming: 'custom', escaped: true });
    if (project === null) return;
    const ctx = resolveProjectContext(project.tmpDir);
    const byDefault = phaseLocator.phaseDirectoryOptions(ctx);
    // `directoryIds` is a null-prototype map; spread it so the strict comparison sees a plain object.
    assert.deepEqual({ ...byDefault.directoryIds }, { 'SETUP-2-thing': 'SETUP' });
    assert.deepEqual(byDefault.unmarkedDirectories, []);
    const skipped = phaseLocator.phaseDirectoryOptions(ctx, undefined, undefined, undefined, { skipEscapedMarkerRoots: true });
    assert.deepEqual({ ...skipped.directoryIds }, {});
    assert.deepEqual(skipped.unmarkedDirectories, ['SETUP-2-thing']);
    const explicitOff = phaseLocator.phaseDirectoryOptions(ctx, undefined, undefined, undefined, { skipEscapedMarkerRoots: false });
    assert.deepEqual(explicitOff.directoryIds, byDefault.directoryIds);
  });

  test('a contained phases root keeps its markers even with the option', (t) => {
    const project = buildProject(t, { naming: 'custom', escaped: false });
    if (project === null) return;
    const ctx = resolveProjectContext(project.tmpDir);
    const skipped = phaseLocator.phaseDirectoryOptions(ctx, undefined, undefined, undefined, { skipEscapedMarkerRoots: true });
    assert.deepEqual({ ...skipped.directoryIds }, { 'SETUP-2-thing': 'SETUP' });
  });

  test('listMilestonePhaseDirs applies the option only when asked', (t) => {
    // Only SETUP-2 is declared. The directory name says SETUP-2; its outside
    // marker says SETUP, which is not declared. The marker moves it out of the
    // window unless the caller opts in to ignoring a marker read outside `.planning/`.
    const roadmap = ['## v1.0 Current', '', '## Phases', '', '- [ ] **Phase SETUP-2: Setup two** - stub', '', '### Phase SETUP-2: Setup two', '', 'b', ''].join('\n');
    const project = buildProject(t, { naming: 'custom', escaped: true, roadmap });
    if (project === null) return;
    const ctx = resolveProjectContext(project.tmpDir);
    const phases = path.join(project.planning, 'phases');
    assert.deepEqual(phaseLocator.listMilestonePhaseDirs(phases, { ctx }), { value: [], scope: 'complete' });
    assert.deepEqual(
      phaseLocator.listMilestonePhaseDirs(phases, { ctx, skipEscapedMarkerRoots: true }),
      { value: ['SETUP-2-thing'], scope: 'complete' },
    );
  });
});

// ─── find-phase / phase-plan-index / roadmap analyze are unchanged (#6746) ────

function cliJson(args, cwd) {
  const result = runGsdTools(args, cwd);
  assert.strictEqual(result.success, true, result.error);
  return JSON.parse(result.output);
}

function locatorView(cwd) {
  const analyze = cliJson(['roadmap', 'analyze'], cwd);
  return {
    findSetup: cliJson(['find-phase', 'SETUP'], cwd),
    findSetup2: cliJson(['find-phase', 'SETUP-2'], cwd),
    planIndexSetup: cliJson(['phase-plan-index', 'SETUP'], cwd).plans.map((p) => p.id),
    analyze: analyze.phases.map((p) => [p.number, p.disk_status]),
  };
}

describe('find-phase, phase-plan-index and roadmap analyze ignore the escaped-root skip (#6746)', { skip: WIN32_SKIP }, () => {
  test('an escaped custom-naming phases/ answers exactly as a contained one', (t) => {
    const escaped = buildProject(t, { naming: 'custom', escaped: true });
    if (escaped === null) return;
    const contained = buildProject(t, { naming: 'custom', escaped: false });
    const viaEscape = locatorView(escaped.tmpDir);
    assert.deepEqual(viaEscape, locatorView(contained.tmpDir));
    // The outside marker still owns the directory for these commands (as before #6746).
    assert.strictEqual(viaEscape.findSetup.found, true);
    assert.strictEqual(viaEscape.findSetup.directory, '.planning/phases/SETUP-2-thing');
    assert.strictEqual(viaEscape.findSetup.phase_number, 'SETUP');
    assert.strictEqual(viaEscape.findSetup2.found, false);
    assert.deepEqual(viaEscape.planIndexSetup, ['SETUP-01']);
    assert.deepEqual(viaEscape.analyze, [['SETUP', 'complete'], ['SETUP-2', 'no_directory']]);
  });

  test('`find-phase SETUP` still finds the directory; `phase-plan-index SETUP` still lists its plan', (t) => {
    const escaped = buildProject(t, { naming: 'custom', escaped: true });
    if (escaped === null) return;
    const found = cliJson(['find-phase', 'SETUP'], escaped.tmpDir);
    assert.strictEqual(found.found, true);
    assert.strictEqual(found.directory, '.planning/phases/SETUP-2-thing');
    const index = cliJson(['phase-plan-index', 'SETUP'], escaped.tmpDir);
    assert.deepEqual(index.plans.map((p) => p.id), ['SETUP-01']);
    assert.strictEqual(index.error, undefined);
  });

  test('`roadmap analyze` keeps the disk status of each declared phase', (t) => {
    const escaped = buildProject(t, { naming: 'custom', escaped: true });
    if (escaped === null) return;
    const rows = cliJson(['roadmap', 'analyze'], escaped.tmpDir).phases.map((p) => [p.number, p.disk_status]);
    assert.deepEqual(rows, [['SETUP', 'complete'], ['SETUP-2', 'no_directory']]);
  });
});

// ─── planning inspect opens nothing outside the planning directory (#6746) ────

const childProcess = require('node:child_process');
const SPAWN_FNS = ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'];

/**
 * Run `fn` while recording the real path of every file `fs.openSync` /
 * `fs.readFileSync` is given by name, and the real `cwd` of every child process
 * started through `node:child_process` (`spawned`).
 */
function recordOpens(fn) {
  const opened = [];
  const spawned = [];
  const originalOpen = fs.openSync;
  const originalRead = fs.readFileSync;
  const originalSpawn = {};
  for (const name of SPAWN_FNS) {
    originalSpawn[name] = childProcess[name];
    childProcess[name] = function patchedSpawn(...args) {
      const options = args.find((a) => a && typeof a === 'object' && !Array.isArray(a));
      if (options && options.cwd) {
        const cwd = String(options.cwd);
        let real;
        try { real = fs.realpathSync(cwd); } catch { real = path.resolve(cwd); }
        spawned.push(real);
      }
      return originalSpawn[name].apply(this, args);
    };
  }
  const note = (target) => {
    if (typeof target !== 'string') return;
    let real;
    try { real = fs.realpathSync(target); } catch { real = path.resolve(target); }
    opened.push(real);
  };
  fs.openSync = function patchedOpenSync(target, ...rest) { note(target); return originalOpen.call(this, target, ...rest); };
  fs.readFileSync = function patchedReadFileSync(target, ...rest) { note(target); return originalRead.call(this, target, ...rest); };
  try {
    return { value: fn(), opened, spawned };
  } finally {
    fs.openSync = originalOpen;
    fs.readFileSync = originalRead;
    for (const name of SPAWN_FNS) childProcess[name] = originalSpawn[name];
  }
}

function isInside(target, root) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

describe('planning inspect opens no file outside the planning directory (#6746)', { skip: WIN32_SKIP }, () => {
  for (const naming of ['custom', 'numeric']) {
    test(`${naming} naming: an escaped phases/ is listed but none of its files is opened`, (t) => {
      const project = buildProject(t, { naming, escaped: true });
      if (project === null) return;
      const ctx = resolveProjectContext(project.tmpDir);
      const externalReal = fs.realpathSync(project.externalDir);
      const { value, opened, spawned } = recordOpens(() => planningInspect.buildPlanningInspect(ctx));
      assert.ok(value.phases.length > 0, 'the row is still listed');
      assert.strictEqual(value.phases[0].scope, 'unreadable');
      assert.deepEqual(opened.filter((p) => isInside(p, externalReal)), []);
      assert.deepEqual(spawned.filter((p) => isInside(p, externalReal)), [], 'no child process starts with a cwd outside the project');
      // Not vacuous: the unrestricted snapshot owner does open those outside files.
      const unrestricted = recordOpens(() => planningSnapshot.buildPlanningSnapshot(ctx));
      assert.ok(unrestricted.opened.some((p) => isInside(p, externalReal)), 'the outside files are readable');
    });
  }

  test('a contained phases/ is read as before (inside files opened, nothing outside)', (t) => {
    const project = buildProject(t, { naming: 'numeric', escaped: false });
    if (project === null) return;
    const ctx = resolveProjectContext(project.tmpDir);
    const planningReal = fs.realpathSync(project.planning);
    const tmpReal = fs.realpathSync(project.tmpDir);
    const { value, opened } = recordOpens(() => planningInspect.buildPlanningInspect(ctx));
    assert.strictEqual(value.phases[0].complete, true);
    assert.ok(opened.some((p) => isInside(p, planningReal) && p.endsWith('-PLAN.md')));
    assert.deepEqual(opened.filter((p) => isInside(p, tmpReal) && !isInside(p, planningReal)), []);
  });

  test('buildPlanningSnapshot reads every phase as before unless phasesRootUnread is set', (t) => {
    const project = buildProject(t, { naming: 'numeric', escaped: true });
    if (project === null) return;
    const ctx = resolveProjectContext(project.tmpDir);
    const normal = planningSnapshot.buildPlanningSnapshot(ctx);
    assert.strictEqual(normal.phases.value[0].planCount, 1);
    assert.strictEqual(normal.phases.value[0].complete, true);
    const unread = planningSnapshot.buildPlanningSnapshot(ctx, { phasesRootUnread: true });
    assert.deepEqual(unread.phases.value, [{
      dir: '01-foo',
      complete: false,
      verificationStatus: null,
      verificationStatusError: null,
      planCount: 0,
      summaryCount: 0,
      scope: 'unreadable',
    }]);
    assert.deepEqual(unread.researchValidationStatus, { value: [], scope: 'unreadable' });
    assert.deepEqual(unread.perPhasePlanNumbering, { value: [], scope: 'unreadable' });
    assert.deepEqual(unread.perPhaseOrphanSummaries, { value: [], scope: 'unreadable' });
    assert.deepEqual(unread.perPhaseWaveMissingPlans, { value: [], scope: 'unreadable' });
  });
});

// ─── #7392: a file name is repository content, so no message prints its control characters ────
describe('#7392: gate messages and control characters in file names', {
  skip: process.platform === 'win32' ? 'Windows rejects control characters in file names' : false,
}, () => {
  test('verify phase-completeness and state advance-plan replace them', (t) => {
    const tmpDir = createTempProject('gsd-7392-names-');
    t.after(() => cleanup(tmpDir));
    const planning = path.join(tmpDir, '.planning');
    const phaseDir = path.join(planning, 'phases', '01-demo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Phase Details\n\n### Phase 1: Demo\n**Goal**: demo\n');
    fs.writeFileSync(
      path.join(planning, 'STATE.md'),
      '---\nstatus: executing\n---\n\n# Project State\n\n## Current Position\n\nPhase: 1\nPlan: 2 of 2\nStatus: Executing\nLast activity: 2026-01-01\n',
    );
    const write = (name, status) => fs.writeFileSync(path.join(phaseDir, name), `---\n${status}\n---\n`);
    write('01-01-a\u001bb-PLAN.md', 'wave: 1');
    write('01-01-a\u001bb-SUMMARY.md', 'status: blocked');
    write('01-02-c\u001bd-PLAN.md', 'wave: 2');
    write('01-09-e\u001bf-SUMMARY.md', 'status: complete');

    const verdict = JSON.parse(runGsdTools(['verify', 'phase-completeness', '1'], tmpDir).output);
    const messages = [...verdict.errors, ...verdict.warnings].join('\n');
    assert.match(messages, /01-01-a\?b-PLAN\.md/);
    assert.match(messages, /01-02-c\?d-PLAN\.md/);
    assert.match(messages, /01-09-e\?f-SUMMARY\.md/);
    assert.ok(!messages.includes('\u001b'), messages);

    const advance = runGsdToolsCaptured(['state', 'advance-plan'], tmpDir);
    assert.match(advance.stderr, /01-01-a\?b-PLAN\.md/);
    assert.ok(!advance.stderr.includes('\u001b'), advance.stderr);
  });

  test('state advance-plan escapes the phase directory name', (t) => {
    const tmpDir = createTempProject('gsd-7392-dirname-');
    t.after(() => cleanup(tmpDir));
    const planning = path.join(tmpDir, '.planning');
    const phaseDir = path.join(planning, 'phases', '01-de\u009bmo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Phase Details\n\n### Phase 1: Demo\n**Goal**: demo\n');
    fs.writeFileSync(
      path.join(planning, 'STATE.md'),
      '---\nstatus: executing\n---\n\n# Project State\n\n## Current Position\n\nPhase: 1\nPlan: 1 of 1\nStatus: Executing\nLast activity: 2026-01-01\n',
    );
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nwave: 1\n---\n');

    const advance = runGsdToolsCaptured(['state', 'advance-plan'], tmpDir);
    assert.ok(advance.stderr.includes('01-de\\u009bmo'), advance.stderr);
    assert.ok(!advance.stderr.includes('\u009b'), 'no raw C1 control');
  });
});

test('#7392: a plans link that leads nowhere is a directory that cannot be listed', { skip: WIN32_SKIP }, (t) => {
  const tmpDir = createTempProject('gsd-7392-link-');
  t.after(() => cleanup(tmpDir));
  const planning = path.join(tmpDir, '.planning');
  const phaseDir = path.join(planning, 'phases', '01-demo');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Phase Details\n\n### Phase 1: Demo\n**Goal**: demo\n');
  fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nwave: 1\n---\n');
  fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '---\nstatus: complete\n---\n');
  try {
    fs.symlinkSync(path.join(tmpDir, 'gone'), path.join(phaseDir, 'plans'));
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'ENOSYS') { t.skip('symlinks unavailable'); return; }
    throw err;
  }
  const index = JSON.parse(runGsdTools(['phase-plan-index', '1', '--json'], tmpDir).output);
  assert.strictEqual(Object.hasOwn(index, 'completion'), false);
  const gate = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);
  assert.strictEqual(gate.success, false);
  assert.strictEqual(JSON.parse(gate.error).reason, 'phase_plan_coverage_incomplete', gate.error);
});

// ─── links in the phase history (#7208) ───────────────────────────────────────

describe('links in the phase history that estimate-calibrate reads (#7208)', { skip: WIN32_SKIP }, () => {
  /** A project whose planning entry `rel` is a link to `target`, or `null` after `t.skip` when links cannot be created. */
  function projectWithLink(t, rel, target) {
    const tmpDir = createTempProject('gsd-7208-link-');
    t.after(() => cleanup(tmpDir));
    const planning = path.join(tmpDir, '.planning');
    const link = path.join(planning, rel);
    if (fs.existsSync(link)) cleanup(link);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      fs.symlinkSync(path.join(tmpDir, target), link);
    } catch {
      t.skip('symlink creation unsupported');
      return null;
    }
    return { tmpDir, planning, link };
  }

  test('a link named like an archive is not an archive', (t) => {
    const project = projectWithLink(t, path.join('milestones', 'MVP-phases'), 'elsewhere');
    if (project === null) return;
    fs.mkdirSync(path.join(project.tmpDir, 'elsewhere', '01-a'), { recursive: true });
    assert.deepEqual(phaseLocator.listArchiveRoots(resolveProjectContext(project.tmpDir)), { value: [], scope: 'complete' });
  });

  for (const rel of ['phases', 'milestones', path.join('phases', '01-a', '01-01-SUMMARY.md')]) {
    test(`a dangling ${path.basename(rel)} link is unreadable history, not absent history`, (t) => {
      const project = projectWithLink(t, rel, 'gone');
      if (project === null) return;
      if (rel.endsWith('.md')) fs.writeFileSync(path.join(path.dirname(project.link), '01-01-PLAN.md'), 'x');
      const saved = path.join(project.planning, 'estimation-calibration.json');
      fs.writeFileSync(saved, 'saved');

      const r = runGsdTools(['--json-errors', 'query', 'estimate-calibrate'], project.tmpDir);
      assert.equal(r.success, false, r.output);
      assert.equal(JSON.parse(r.error).reason, 'estimate_phases_unreadable');
      assert.equal(fs.readFileSync(saved, 'utf8'), 'saved');
    });
  }
});
