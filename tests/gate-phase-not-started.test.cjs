'use strict';

/**
 * #7877, #6914: `check phase-not-started`, the one mapping from the disk status of a phase to "may a command
 * convert this phase". Disk status alone decides; the roadmap checkbox does not.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { lookupRoadmapPhase } = require('../gsd-core/bin/lib/roadmap.cjs');
const { phaseStartStatus, evaluatePhaseNotStarted } = require('../gsd-core/bin/lib/gate-phase-not-started.cjs');
const { DISK_STATUS } = require('../gsd-core/bin/lib/phase-status.cjs');

const PHASES = [
  { id: '8', folder: '08-eight' },
  { id: '12', folder: '12-twelve' },
  { id: '2.1', folder: '02.1-inserted' },
  { id: '12A', folder: '12A-letter' },
];

const FILES = {
  empty: [],
  discussed: ['CONTEXT'],
  researched: ['RESEARCH'],
  planned: ['01-PLAN'],
  partial: ['01-PLAN', '02-PLAN', '01-SUMMARY'],
  executed: ['01-PLAN', '01-SUMMARY'],
  complete: ['01-PLAN', '01-SUMMARY', 'VERIFICATION'],
};

const EXPECTED = {
  no_directory: 'not_started',
  empty: 'not_started',
  discussed: 'not_started',
  researched: 'not_started',
  planned: 'in_progress',
  partial: 'in_progress',
  executed: 'in_progress',
  complete: 'completed',
};

describe('check phase-not-started (#7877)', () => {
  let root;

  beforeEach(() => {
    root = createTempProject('gsd-gate-started-');
    const body = PHASES.map(({ id }) => `- [x] **Phase ${id}: Name ${id}**\n`).join('')
      + PHASES.map(({ id }) => `\n### Phase ${id}: Name ${id}\n\n**Goal:** g\n`).join('');
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${body}`);
  });
  afterEach(() => cleanup(root));

  function setDisk(folder, status) {
    const dir = path.join(root, '.planning', 'phases', folder);
    cleanup(dir);
    if (status === 'no_directory') return;
    fs.mkdirSync(dir, { recursive: true });
    const token = folder.split('-')[0];
    for (const name of FILES[status]) {
      const body = name === 'VERIFICATION' ? '---\nstatus: passed\n---\n' : '# x\n';
      fs.writeFileSync(path.join(dir, `${token}-${name}.md`), body);
    }
  }

  function gate(...args) {
    const result = runGsdTools(['check', 'phase-not-started', ...args], root);
    assert.equal(result.success, true, result.error);
    return JSON.parse(result.output);
  }

  test('parity: each disk status of src/phase-status.cts has one answer', () => {
    assert.deepEqual(Object.values(DISK_STATUS).sort(), Object.keys(EXPECTED).sort());
    for (const disk of Object.values(DISK_STATUS)) assert.equal(phaseStartStatus(disk), EXPECTED[disk], disk);
    assert.equal(phaseStartStatus('paused'), null);
    assert.equal(phaseStartStatus('constructor'), null);
  });

  for (const disk of Object.keys(EXPECTED)) {
    test(`disk status ${disk}`, () => {
      setDisk('08-eight', disk);
      const got = gate('8');
      assert.equal(got.disk_status, disk);
      assert.equal(got.status, EXPECTED[disk]);
      assert.equal(got.block, EXPECTED[disk] !== 'not_started');
      assert.equal(got.forced, false);
      assert.equal(got.message.includes('--force'), got.block);
    });
  }

  test('rows 2 and 3: a planned phase blocks without --force, for each spelling', () => {
    for (const { folder } of PHASES) setDisk(folder, 'planned');
    for (const phase of ['8', '08', '12', '2.1', '02.1', '12A', '12a']) {
      const blocked = gate(phase);
      assert.equal(blocked.block, true, phase);
      assert.equal(blocked.phase, phase);
      const forced = gate(phase, '--force');
      assert.equal(forced.block, false, phase);
      assert.equal(forced.forced, true, phase);
      assert.equal(forced.status, 'in_progress', phase);
    }
  });

  // Phase 1 is shipped (its details are collapsed) and phase 30 is planned: the report lists neither.
  for (const [milestone, id, folder] of [['shipped', '1', '01-old'], ['planned', '30', '30-later']]) {
    test(`a phase of a ${milestone} milestone gets the status of its folder`, () => {
      fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ['# Roadmap', '',
        '<details>', '<summary>v1.0 (shipped)</summary>', '', '### Phase 1: Old', '', '</details>', '',
        '## Milestone v2.0: now', '', '### Phase 8: Name 8', '', '**Goal:** g', ''].join('\n'));
      fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
      for (const disk of ['planned', 'partial', 'complete']) {
        setDisk(folder, disk);
        const got = gate(id);
        assert.deepEqual([got.disk_status, got.status, got.block], [disk, EXPECTED[disk], true], disk);
        assert.equal(gate(id, '--force').block, false, disk);
      }
    });
  }

  // One case for each answer of the phase locator, with a plan in the folder and without one.
  const LOOKUPS = [
    // [locator status, config, folders, typed phase, answer: 'folder', 'unreadable' or 'absent', cause]
    ['directory', {}, ['02-b'], '2', 'folder'],
    ['directory', { project_code: 'CK' }, ['02-b'], 'CK-02', 'folder'],
    ['directory', { project_code: 'CK' }, ['02-b'], 'ck-02', 'folder'],
    ['directory', { phase_naming: 'custom' }, ['AUTH-1-auth'], 'AUTH-1', 'folder'],
    ['foreign_prefix', {}, ['02-b'], 'CK-02', 'unreadable', /project code/],
    ['foreign_prefix', {}, ['02-b'], 'CK-2', 'unreadable', /project code/],
    ['foreign_prefix', {}, ['02-b'], 'XX-2', 'unreadable', /project code/],
    ['foreign_prefix', { project_code: 'CK' }, ['02-b'], 'ZZ-02', 'unreadable', /project code/],
    ['absent, with a prefix', {}, ['02-b'], 'ck-02', 'unreadable', /project code/],
    ['ambiguous', {}, ['03-c', '03-d'], '3', 'unreadable', /more than one folder/],
    ['ambiguous, with a roadmap row', {}, ['02-a', '02-b'], '2', 'unreadable', /more than one folder/],
    ['absent', {}, ['02-b'], '99', 'absent'],
    ['absent, with a prefix', {}, ['02-b'], 'AUTH-9', 'absent'],
  ];

  for (const [status, config, folders, phase, answer, cause] of LOOKUPS) {
    test(`locator answer ${status}: ${phase} with ${JSON.stringify(config)}`, () => {
      fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 2: B\n\n**Goal:** g\n');
      fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
      for (const planned of [true, false]) {
        const phasesDir = path.join(root, '.planning', 'phases');
        cleanup(phasesDir);
        for (const folder of folders) {
          fs.mkdirSync(path.join(phasesDir, folder), { recursive: true });
          const token = /^(?:AUTH-)?\d+/.exec(folder)[0];
          if (planned) fs.writeFileSync(path.join(phasesDir, folder, `${token}-01-PLAN.md`), '# x\n');
        }
        for (const force of [false, true]) {
          const label = `planned ${planned}, force ${force}`;
          const result = runGsdTools(['check', 'phase-not-started', phase, ...(force ? ['--force'] : [])], root);
          assert.equal(result.exitCode ?? 0, answer === 'unreadable' ? 69 : 0, `${label}: ${result.output}`);
          if (answer === 'unreadable') {
            const got = JSON.parse(result.output);
            // --force does not open this answer.
            assert.equal(got.block, true, label);
            assert.match(got.message, cause, label);
          } else {
            const got = JSON.parse(result.output);
            const started = answer === 'folder' && planned;
            assert.deepEqual([got.status, got.block], [started ? 'in_progress' : 'not_started', started && !force], label);
          }
        }
      }
    });
  }

  test('property: no spelling that roadmap get-phase finds passes a phase with a plan', () => {
    const ctx = resolveProjectContext(root);
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 2: B\n\n**Goal:** g\n');
    setDisk('02-b', 'planned');
    let found = 0;
    fc.assert(fc.property(
      fc.constantFrom({}, { project_code: 'CK' }, { phase_naming: 'custom' }),
      fc.constantFrom('', 'CK-', 'ck-', 'Ck-', 'XX-', 'AUTH-', 'M1-', 'PROJ.01-', 'Phase '),
      fc.constantFrom('', '0', '00'),
      fc.constantFrom('', '-b', '.0', 'A'),
      (config, prefix, zeros, tail) => {
        fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));
        const phase = `${prefix}${zeros}2${tail}`;
        if (lookupRoadmapPhase(ctx, phase).found !== true) return;
        found += 1;
        assert.equal(evaluatePhaseNotStarted({ ctx, args: [phase] }).block, true, `${phase} ${JSON.stringify(config)}`);
      },
    ), { seed: 7877, numRuns: 200 });
    assert.ok(found > 0);
  });

  test('with a project code, each letter case finds the phase', () => {
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ project_code: 'CK' }));
    setDisk('CK-08-eight', 'no_directory');
    fs.mkdirSync(path.join(root, '.planning', 'phases', 'CK-08-eight'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'phases', 'CK-08-eight', '08-01-PLAN.md'), '# x\n');
    for (const phase of ['CK-08', 'ck-08', '8']) assert.equal(gate(phase).block, true, phase);
  });

  test('row 4: a phase without a folder is not started', () => {
    setDisk('08-eight', 'planned');
    const got = gate('99');
    assert.equal(got.status, 'not_started');
    assert.equal(got.block, false);
    assert.equal(got.disk_status, 'no_directory');
  });

  test('without a roadmap the answer is unreadable, exit status 69', () => {
    fs.unlinkSync(path.join(root, '.planning', 'ROADMAP.md'));
    const result = runGsdTools(['check', 'phase-not-started', '8'], root);
    assert.equal(result.exitCode, 69, result.output);
  });

  test('a roadmap that cannot be read is unreadable, exit status 69', () => {
    fs.unlinkSync(path.join(root, '.planning', 'ROADMAP.md'));
    fs.mkdirSync(path.join(root, '.planning', 'ROADMAP.md'));
    const result = runGsdTools(['check', 'phase-not-started', '8'], root);
    assert.equal(result.exitCode, 69, result.output);
  });

  test('a call without a phase, or with an unknown flag, is a usage error', () => {
    assert.equal(runGsdTools(['check', 'phase-not-started'], root).success, false);
    assert.equal(runGsdTools(['check', 'phase-not-started', '8', '--nope'], root).success, false);
    assert.equal(typeof evaluatePhaseNotStarted, 'function');
  });

  test('--force of the run applies with --run', () => {
    setDisk('08-eight', 'planned');
    for (const [text, block] of [['8 --force', false], ['8', true]]) {
      const started = runGsdTools(['run', 'start', 'mvp-phase', '--', ...text.split(' ')], root);
      assert.equal(started.success, true, started.error);
      const { run } = JSON.parse(started.output);
      assert.equal(gate('@run:phase', '--run', run).block, block, text);
    }
  });
});
