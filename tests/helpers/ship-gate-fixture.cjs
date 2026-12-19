'use strict';

// Shared fixture for the #5482 engine backstop: an ACTIVE overlay capability (no consent gate, no
// activation key) declaring blocking `ship:pre` gates, run under a clean HOME/XDG so the user's real
// capabilities cannot leak in.
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, createTempDir, cleanup } = require('../helpers.cjs');
const { seedWorkstream } = require('../fixtures/index.cjs');

const GATE_ROADMAP = '# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 2: Build\n**Goal:** Build\n';

// An engines range no build satisfies: the capability fails to load.
const UNLOADABLE_ENGINES = '>=999.0.0';

// One row per consumer that parses its argument as shell again: a gate command that re-parses the phase dir placeholder.
const REPARSING_CONSUMERS = [
  ['eval', 'eval "test -e \\"${GSD_GATE_PHASE_DIR}/BLOCKER\\""'],
  ['sh -c', 'sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
  ['bash -c', 'bash -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
  ['trap', 'trap "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" EXIT'],
  ['xargs sh -c', 'echo x | xargs sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER"'],
  ['find -exec sh -c', 'find . -prune -exec sh -c "test -e ${GSD_GATE_PHASE_DIR}/BLOCKER" \\;'],
];

function writeGateCap(home, { command, predicate, blocking = true, onError = 'halt', gates, engines = '>=0.0.0', id = 'open-work', manifest = {} }) {
  const capDir = path.join(home, '.gsd', 'capabilities', id);
  fs.mkdirSync(capDir, { recursive: true });
  fs.writeFileSync(path.join(capDir, 'capability.json'), JSON.stringify({
    id, role: 'feature', version: '1.0.0', title: 'Open Work',
    description: '#5482 engine backstop fixture', tier: 'standard', requires: [],
    engines: { gsd: engines }, runtimeCompat: { supported: ['*'], unsupported: [] },
    skills: [], agents: [], hooks: [], config: {}, steps: [], contributions: [],
    gates: (gates ?? [{ check: { predicate: predicate ?? { kind: 'command-exit-zero', command } }, blocking, onError }])
      .map((g) => ({ point: 'ship:pre', ...g })),
    ...manifest,
  }));
}

// The fixture project of the #5482 suites, built once (call from `before`): a template tree, the project a test runs in and
// the capability home. `restoreGateProject` (from `beforeEach`) gives each test a fresh copy of the template and an empty home.
// The template is read-only after `buildGateProject`, so `before`/`after` own it; the per-test dirs are removed in `afterEach`.
function buildGateProject() {
  const template = createTempProject();
  fs.writeFileSync(path.join(template, '.planning', 'ROADMAP.md'), GATE_ROADMAP);
  fs.writeFileSync(path.join(template, '.planning', 'STATE.md'), '# State\n\n**Status:** In progress\n');
  for (const dir of ['01-foundation', '02-build']) fs.mkdirSync(path.join(template, '.planning', 'phases', dir), { recursive: true });
  return { template };
}

// Sets `project.tmpDir` and `project.home` for one test; `releaseGateProject` (from `afterEach`) removes them.
function restoreGateProject(project) {
  project.tmpDir = createTempDir('gsd-5482-run-');
  project.home = createTempDir('gsd-5482-home-');
  fs.cpSync(project.template, project.tmpDir, { recursive: true });
}

function releaseGateProject({ tmpDir, home }) {
  for (const dir of [tmpDir, home]) cleanup(dir);
}

function disposeGateProject({ template }) {
  cleanup(template);
}

// Workstream `alpha`: STATE.md declares milestone v1.0, but NO ROADMAP.md of its own — this is
// what makes getMilestonePhaseFilter throw internally and degrade to SCOPE.UNREADABLE for this
// workstream's window (#3597). Returns its phases dir.
function seedUnreadableAlphaWorkstream(cwd, phaseNames) {
  seedWorkstream(cwd, {
    name: 'alpha',
    state: '---\nmilestone: v1.0\n---\n\n# GSD State\n',
    active: true,
  });
  const alphaPhases = path.join(cwd, '.planning', 'workstreams', 'alpha', 'phases');
  for (const dir of phaseNames) {
    fs.mkdirSync(path.join(alphaPhases, dir), { recursive: true });
  }
  return alphaPhases;
}

// A directory symlink; where the platform cannot create one the test is skipped and false returned.
function symlinkDirOrSkip(t, target, linkPath) {
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (err) {
    if (err && ['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) {
      t.skip(`symlink creation is not available on this platform (${err.code})`);
      return false;
    }
    throw err;
  }
}

module.exports = { symlinkDirOrSkip, GATE_ROADMAP, UNLOADABLE_ENGINES, REPARSING_CONSUMERS, writeGateCap, buildGateProject, restoreGateProject, releaseGateProject, disposeGateProject, seedUnreadableAlphaWorkstream };
