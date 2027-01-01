'use strict';

/**
 * #6533 (ADR-6178 increment 1): the compatibility test. A manifest whose hooks carry no `executionContexts` keeps
 * the v1.21.0 quick dispatch at every quick and quick-batch call, for every mode set, fresh and resumed.
 *
 * This file measures which hooks each quick `loop render-hooks` call returns: every call line is taken verbatim from
 * the shipped fences (tests/helpers/quick-render-calls.cjs), run under a stub `gsd_run` per mode set and resume state, and each
 * recorded argument vector goes through the real CLI against an installed, unannotated capability. In v1.21.0 each
 * host renders each point once with every active hook, so per host and point exactly one render returns the array an
 * unqualified render returns and every other render returns none of the capability's hooks. Which kinds the text
 * dispatches, and under which flags, is the `quick-legacy-hook-dispatch` text contract
 * (tests/text-contracts.quick-hooks.test.cjs). A quick call that is not a render must leave the task directory as it was.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, createTempDir, cleanup, runGsdTools, TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
const { quickHookCallLines, recordInvocations } = require('./helpers/quick-render-calls.cjs');
const { resolveAtFileOutput } = require('../gsd-core/bin/lib/io.cjs');

const CAP_ID = 'compat-demo';
const QUICK_ID = '260101-abc';

/** An unannotated feature capability with hooks at both quick points and one point quick never reaches. */
const MANIFEST = {
  id: CAP_ID,
  role: 'feature',
  version: '1.0.0',
  title: 'Compat demo',
  description: 'ADR-6178 compatibility fixture: no hook names executionContexts',
  tier: 'standard',
  requires: [],
  runtimeCompat: { supported: ['*'], unsupported: [] },
  skills: [],
  agents: [],
  hooks: [],
  config: {},
  commands: [{ family: 'compat', module: 'router.cjs', router: 'run' }],
  steps: [
    { point: 'plan:pre', ref: { command: 'compat plan-pre' }, produces: [], consumes: [], onError: 'skip' },
    { point: 'execute:post', ref: { command: 'compat execute-post' }, produces: [], consumes: [], onError: 'skip' },
    { point: 'plan:post', ref: { command: 'compat plan-post' }, produces: [], consumes: [], onError: 'skip' },
  ],
  contributions: [
    { point: 'plan:pre', into: 'planner', produces: [], consumes: [], fragment: { inline: 'COMPAT PLANNER FRAGMENT' } },
  ],
  gates: [
    { point: 'plan:pre', check: { query: 'compat-plan-gate' }, blocking: false, onError: 'skip' },
    { point: 'execute:post', check: { query: 'compat-post-gate' }, blocking: true, onError: 'halt' },
  ],
};

// What a quick run varies in its hook calls: the mode set (every one ADR-6178 D3 allows) and whether it resumes. Each
// row runs every call line of both hosts. Which call a command reaches under which flag (`--full` is the full mode
// set) is the `quick-legacy-hook-dispatch` text contract's, not a row here.
const RUNS = [
  ...['none', 'discuss', 'research', 'validate', 'discuss,research', 'discuss,validate', 'research,validate', 'discuss,research,validate']
    .map((modes) => ({ name: `fresh run, modes ${modes}`, modes })),
  { name: 'resumed run, modes none', modes: 'none', resumed: true },
  { name: 'resumed run, modes discuss,research,validate', modes: 'discuss,research,validate', resumed: true },
];

let project;
let gsdHome;
let taskDir;

function parse(result, label) {
  assert.equal(result.exitCode, 0, `${label}: ${result.error || ''}`);
  return JSON.parse(resolveAtFileOutput(result.output));
}

function render(argv) {
  return parse(runGsdTools(argv, project, { GSD_HOME: gsdHome }), argv.join(' '));
}

/** A recorded call that is not a render, run in this process with its stdin. */
function runOther(argv, stdin) {
  const env = { ...process.env, ...TEST_ENV_BASE, GSD_HOME: gsdHome };
  return require(TOOLS_PATH).runCliSync({ argv, cwd: project, env, stdin });
}

const ours = (hooks) => hooks.filter((h) => h.capId === CAP_ID);
const listing = (dir) => fs.readdirSync(dir).sort();

before(() => {
  project = createTempProject('gsd-6533-compat-');
  fs.writeFileSync(path.join(project, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  taskDir = path.join(project, '.planning', 'quick', `${QUICK_ID}-demo-task`);
  fs.mkdirSync(taskDir, { recursive: true });
  gsdHome = createTempDir('gsd-6533-compat-home-');
  const capDir = path.join(gsdHome, '.gsd', 'capabilities', CAP_ID);
  fs.mkdirSync(capDir, { recursive: true });
  fs.writeFileSync(path.join(capDir, 'capability.json'), JSON.stringify(MANIFEST));
});

after(() => {
  cleanup(project);
  cleanup(gsdHome);
});

describe('#6533 an unannotated manifest dispatches exactly as v1.21.0 on every quick path', () => {
  test('control: the installed capability is loaded and an unqualified render returns its hooks at both quick points', () => {
    assert.deepEqual(ours(render(['loop', 'render-hooks', 'plan:pre', '--raw']).activeHooks).map((h) => h.kind), ['step', 'contribution', 'gate']);
    assert.deepEqual(ours(render(['loop', 'render-hooks', 'execute:post', '--raw']).activeHooks).map((h) => h.kind), ['step', 'gate']);
  });

  const calls = quickHookCallLines();

  test('the quick hosts render plan:pre and execute:post, and quick-batch renders plan:pre, from the shipped fences', () => {
    // An annotated render (`--context quick`) returns no hook of this manifest, whatever its point: the rows below check that.
    const points = (host) => [...new Set(calls.filter((c) => c.host === host && /loop render-hooks/.test(c.text) && !/--context quick(?=\s)/.test(c.text))
      .map((c) => /loop render-hooks\s+([a-z:]+)/.exec(c.text)[1]))].sort();
    assert.deepEqual(points('quick'), ['execute:post', 'plan:pre']);
    assert.deepEqual(points('quick-batch'), ['plan:pre']);
  });

  for (const run of RUNS) {
    test(`${run.name}: per host and point, one render returns the v1.21.0 hook set and no other render returns any of its hooks`, () => {
      const recorded = recordInvocations(calls, { quickId: QUICK_ID, modes: run.modes, resumed: run.resumed });
      const baseline = new Map();
      const unqualified = (point) => {
        if (!baseline.has(point)) baseline.set(point, render(['loop', 'render-hooks', point, '--raw']).activeHooks);
        return baseline.get(point);
      };
      const hits = new Map(); // `<host> <point>` → the number of renders that returned the capability's hooks
      for (const call of calls) {
        for (const argv of recorded.get(`${call.file}:${call.line}`) || []) {
          if (argv[0] !== 'loop' || argv[1] !== 'render-hooks') continue;
          const point = argv[2];
          const envelope = render(argv);
          const mine = ours(envelope.activeHooks);
          if (mine.length === 0) continue;
          const key = `${call.host} ${point}`;
          hits.set(key, (hits.get(key) || 0) + 1);
          assert.deepEqual(envelope.activeHooks, unqualified(point), `${call.file}:${call.line} (${argv.join(' ')}) must return exactly the v1.21.0 set`);
        }
      }
      assert.deepEqual(Object.fromEntries([...hits].sort()), {
        'quick execute:post': 1,
        'quick plan:pre': 1,
        'quick-batch plan:pre': 1,
      });
    });
  }

  test('a quick call that is not a render leaves the task directory as it was for an unannotated manifest', () => {
    for (const run of RUNS) {
      const recorded = recordInvocations(calls, { quickId: QUICK_ID, modes: run.modes, resumed: run.resumed });
      for (const call of calls) {
        for (const argv of recorded.get(`${call.file}:${call.line}`) || []) {
          if (argv[0] === 'loop') continue;
          const before = listing(taskDir);
          const r = runOther(argv, 'demo task');
          assert.equal(r.exitCode, 0, `${run.name}: ${argv.join(' ')}: ${r.stderr}`);
          assert.deepEqual(listing(taskDir), before, `${run.name}: ${argv.join(' ')} must write nothing`);
        }
      }
    }
  });
});
