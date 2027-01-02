'use strict';

// #7879: the start of execute-phase answers what the shell computed, and --tdd and --auto take effect through it.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cli, ok, project, start, record, summary } = require('./helpers/execute-run.cjs');

describe('#7879: the all-summarized decision of a run', () => {
  const BOTH = ['01-01', '01-02'];
  const ask = (t, { text = '01', done = [], halted = [], report, marked = false }) => {
    const p = project(t, { plans: BOTH, git: false });
    const past = Date.now() - 120000;
    fs.writeFileSync(path.join(p.phaseDir, '01-02-PLAN.md'), '---\nwave: 2\ndepends_on: [01-01]\n---\n# Plan\n');
    for (const id of done) summary(p.phaseDir, id, { at: past });
    for (const id of halted) summary(p.phaseDir, id, { status: 'halted', at: past });
    if (report) fs.writeFileSync(path.join(p.phaseDir, '01-VERIFICATION.md'), `---\nstatus: ${report}\n---\n# Verification\n`);
    if (marked) {
      fs.writeFileSync(path.join(p.planning, 'ROADMAP.md'), '# Roadmap\n\n- [x] **Phase 1: x**\n\n### Phase 1: x\n**Goal:** g\n');
    }
    return ok(p.dir, ['verification', 'all-summarized', '--run', start(p.dir, text).run]).decision;
  };

  test('each decision comes from the run, the plan files, the roadmap and the report', (t) => {
    for (const [decision, facts] of [
      ['exit-filtered', { text: '01 --gaps-only' }],
      ['exit-blocked', { halted: ['01-01'] }],
      ['exit-not-ready', {}],
      ['resume-at-gates', { done: BOTH }],
      ['update-roadmap', { done: BOTH, report: 'passed' }],
      ['exit-unchanged', { done: BOTH, report: 'passed', marked: true }],
      ['present-route', { done: BOTH, report: 'gaps_found' }],
    ]) assert.equal(ask(t, facts), decision, decision);
  });
});

describe('#7879: begin-phase of a phase that does not exist', () => {
  test('with --run it is refused and nothing is written; without --run the given name is taken', (t) => {
    const p = project(t, { git: false });
    const state = path.join(p.planning, 'STATE.md');
    const before = '# State\n\n## Current Position\n\nPhase: 1 (x)\nStatus: Ready to plan\n';
    fs.writeFileSync(state, before);
    const { run } = start(p.dir, '01');
    const refused = cli(p.dir, ['state','begin-phase', '--phase', '09', '--run', run]);
    assert.notEqual(refused.exitCode, 0);
    assert.equal(refused.json.reason, 'phase_not_found');
    assert.equal(fs.readFileSync(state, 'utf-8'), before);
    ok(p.dir, ['state', 'begin-phase', '--phase', '09', '--name', 'later']);
    assert.match(fs.readFileSync(state, 'utf-8'), /^Phase: 09 \(later\)/m);
  });
});

const configFile = (p) => path.join(p.planning, 'config.json');
const config = (p) => JSON.parse(fs.readFileSync(configFile(p), 'utf-8'));
const init = (p, run) => ok(p.dir, ['init', 'execute-phase', '--run', run]);
const hooks = (list) => list.map((hook) => hook.capId).sort();

describe('#7879: --tdd', () => {
  const facts = (t, text, workflow) => {
    const p = project(t, { config: workflow ? { workflow } : {}, planBody: '---\nwave: 1\ntype: tdd\n---\n# Plan\n' });
    const run = start(p.dir, text).run;
    const before = fs.readFileSync(configFile(p), 'utf-8');
    const answer = init(p, run);
    const applicable = ok(p.dir, ['phase.tdd-applicable', path.join(p.phaseDir, '01-01-PLAN.md'), '--run', run]);
    assert.equal(fs.readFileSync(configFile(p), 'utf-8'), before, 'no config is written');
    return { tdd: answer.tdd_mode, hooks: hooks(answer.execute_post_hooks), config: applicable.config_tdd_mode };
  };

  test('--tdd with the config off gives what the config on gives', (t) => {
    const off = facts(t, '01');
    const flag = facts(t, '01 --tdd');
    const on = facts(t, '01', { tdd_mode: true });
    assert.equal(off.tdd, false);
    assert.equal(off.config, false);
    assert.ok(!off.hooks.includes('tdd'));
    assert.equal(flag.tdd, true);
    assert.equal(flag.config, true);
    assert.ok(flag.hooks.includes('tdd'));
    assert.deepEqual(flag, on);
  });
});

describe('#7879: the auto chain flag', () => {
  const after = (t, text, continued) => {
    const p = project(t, { config: { workflow: { _auto_chain_active: true, auto_advance: true } } });
    const run = start(p.dir, text).run;
    init(p, run);
    if (continued) {
      const value = config(p);
      value.workflow._auto_chain_active = true;
      fs.writeFileSync(configFile(p), JSON.stringify(value));
      start(p.dir, `${continued} --run ${run}`);
      init(p, run);
    }
    return config(p).workflow;
  };

  test('cleared only without --auto, also in a continuation; auto_advance stays', (t) => {
    const plain = after(t, '01');
    const auto = after(t, '01 --auto');
    const continuedWithout = after(t, '01 --auto', '01');
    assert.deepEqual([plain._auto_chain_active, auto._auto_chain_active, continuedWithout._auto_chain_active], [false, true, false]);
    assert.deepEqual([plain.auto_advance, auto.auto_advance, continuedWithout.auto_advance], [true, true, true]);
  });

  test('--no-transition is a value of this call only', (t) => {
    const p = project(t);
    const run = start(p.dir, '01 --no-transition').run;
    assert.equal(record(p.planning, run).values.no_transition, true);
    start(p.dir, `01 --run ${run}`);
    assert.equal(ok(p.dir, ['run', 'get', '--run', run, 'no_transition']), false);
  });
});

describe('#7879: the values that the shell computed', () => {
  test('runtime, worktree setting, stall limits, submodule paths and context window come from the verb', (t) => {
    const p = project(t, {
      config: { context_window: 123456, workflow: { use_worktrees: false }, executor: { stall_detect_interval_minutes: 3, stall_threshold_minutes: 9 } },
    });
    fs.writeFileSync(path.join(p.dir, '.gitmodules'), '[submodule "f"]\n\tpath = vendor/foo\n\turl = ./f\n');
    const answer = init(p, start(p.dir, '01').run);
    assert.equal(typeof answer.runtime, 'string');
    assert.equal(answer.use_worktrees, false);
    assert.equal(answer.stall_detect_interval_minutes, 3);
    assert.equal(answer.stall_threshold_minutes, 9);
    assert.deepEqual(answer.submodule_paths, ['vendor/foo']);
    assert.equal(answer.context_window, 123456);
    assert.equal(answer.phase_number, '01');
  });
});

describe('#7879: the other grammars and verbs without the new options', () => {
  test('init execute-phase and phase-plan-index answer as before', (t) => {
    const p = project(t, { plans: ['01-01', '01-02'] });
    const plain = ok(p.dir, ['init', 'execute-phase', '01']);
    assert.deepEqual([plain.phase_number, plain.plan_count, plain.incomplete_count, plain.tdd_mode], ['01', 2, 2, false]);
    const index = ok(p.dir, ['phase-plan-index', '01']);
    assert.deepEqual(index.plans.map((e) => [e.id, e.has_summary]), [['01-01', false], ['01-02', false]]);
  });

  test('the six grammars of #7877 store the same values', (t) => {
    const p = project(t);
    const stored = (workflow, text) => start(p.dir, text, workflow).values;
    assert.deepEqual(stored('add-backlog', '--backlog fix it'), { description: 'fix it' });
    assert.deepEqual(stored('add-phase', 'fix it'), { description: 'fix it' });
    assert.deepEqual(stored('insert-phase', '1 fix it --sibling'), { sibling: true, after: '1', description: 'fix it' });
    assert.deepEqual(stored('edit-phase', '1 --force'), { force: true, phase: '1' });
    assert.deepEqual(stored('remove-phase', '1'), { phase: '1' });
    assert.deepEqual(stored('mvp-phase', '1 --text'), { force: false, text: true, phase: '1' });
  });
});

// The step, not a verb, decides that no next wave is offered: it reads which plans of the index have no SUMMARY.
describe('#7879: what the report after a wave decides on', () => {
  test('the plan index marks the plans of a later wave as open, and none after the last wave', (t) => {
    const p = project(t, { plans: [] });
    // The index takes a plan's wave from depends_on.
    for (const [plan, wave, dependsOn] of [['01-01', 1, '[]'], ['01-02', 2, '["01-01"]']]) {
      fs.writeFileSync(path.join(p.phaseDir, `${plan}-PLAN.md`), `---\nwave: ${wave}\ndepends_on: ${dependsOn}\n---\n# Plan\n`);
    }
    const open = () => ok(p.dir, ['query', 'phase-plan-index', '01']).plans
      .filter((plan) => plan.has_summary !== true).map((plan) => [plan.id, plan.wave]);
    fs.writeFileSync(path.join(p.phaseDir, '01-01-SUMMARY.md'), '# Summary\n');
    assert.deepEqual(open(), [['01-02', 2]]);
    fs.writeFileSync(path.join(p.phaseDir, '01-02-SUMMARY.md'), '# Summary\n');
    assert.deepEqual(open(), []);
  });
});

describe('#7879: the end of a run', () => {
  test('a run that ends is gone; a run that stopped is kept', (t) => {
    const p = project(t, { plans: [] });
    const done = start(p.dir, '01').run;
    assert.equal(init(p, done).plan_count, 0);
    ok(p.dir, ['run', 'end', '--run', done]);
    const stopped = start(p.dir, '01').run;
    assert.deepEqual(ok(p.dir, ['run', 'list']).runs.map((r) => r.run), [stopped]);
  });

  test('verify-work has a run of its own, and it keeps the collected test files', (t) => {
    const p = project(t);
    const run = start(p.dir, '01', 'verify-work').run;
    ok(p.dir, ['run', 'test-files', '--run', run, '--stdin'], { input: 'tests/a.test.js\n' });
    assert.deepEqual(record(p.planning, run).state.test_files, ['tests/a.test.js']);
  });

  test('the disposition verb works without any run', (t) => {
    const p = project(t);
    fs.writeFileSync(path.join(p.phaseDir, '01-REVIEW.md'), '---\nstatus: clean\nfindings:\n  critical: 0\n---\n# Review\n');
    ok(p.dir, ['review', 'disposition', '--phase-dir', p.phaseDir, '--phase-number', '01']);
    assert.ok(!fs.existsSync(path.join(p.planning, 'runs')));
  });
});
