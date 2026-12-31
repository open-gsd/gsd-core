'use strict';

// #7879: the start of execute-phase answers what the shell computed, and --tdd and --auto take effect through it.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ok, project, start, record } = require('./helpers/execute-run.cjs');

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
