'use strict';

// #7879 (#7580): the dispatch of a plan is stored in the run, and both probes read it in a process of their own.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TOOLS_PATH } = require('./helpers.cjs');
const { runSeamAsync } = require('./helpers/process-seam.cjs');
const { cli, ok, environment, project, git, commit, start, record, setDispatchTime, summary } = require('./helpers/execute-run.cjs');

/** A started run with each plan dispatched. */
function dispatched(t, options = {}) {
  const p = project(t, options);
  const run = start(p.dir, p.phase).run;
  for (const plan of options.plans ?? ['01-01']) ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', plan]);
  return { ...p, run };
}

const completion = (p, plan = '01-01') => ok(p.dir, ['check', 'plan-completion', '--run', p.run, '--plan', plan]);
const progress = (p, plan = '01-01') => ok(p.dir, ['check', 'plan-progress', '--run', p.run, '--plan', plan]);
const at = (p, plan = '01-01') => record(p.planning, p.run).state.dispatches[plan].at;
const later = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();

describe('#7879: completion of a dispatched plan', () => {
  // Old behavior: the step compared the SUMMARY time with a DISPATCH_TS that the caller held in another shell. An
  // empty value parses to no date, so the comparison was false and this run's blocked SUMMARY counted as old.
  test('#7580: a blocked SUMMARY written after the dispatch is new and reported as blocked', (t) => {
    const p = dispatched(t);
    summary(p.phaseDir, '01-01', { status: 'blocked', at: later(at(p), 1000) });
    const answer = completion(p);
    assert.equal(answer.summary_is_new, true);
    assert.equal(answer.state, 'blocked');
    assert.equal(answer.summary_exists, true);
  });

  test('a SUMMARY one second before, at and after the dispatch, and none', (t) => {
    const p = dispatched(t);
    setDispatchTime(p.planning, p.run, '01-01', '2026-03-01T10:00:00.000Z');
    const seen = [];
    for (const offset of [-1000, 0, 1000]) {
      summary(p.phaseDir, '01-01', { status: 'blocked', at: later('2026-03-01T10:00:00.000Z', offset) });
      const answer = completion(p);
      seen.push([answer.summary_is_new, answer.state]);
    }
    assert.deepEqual(seen, [[false, 'open'], [true, 'blocked'], [true, 'blocked']]);
    fs.unlinkSync(path.join(p.phaseDir, '01-01-SUMMARY.md'));
    const none = completion(p);
    assert.deepEqual([none.summary_exists, none.summary_is_new, none.state], [false, false, 'open']);
  });

  test('SUMMARY with commits is complete; SUMMARY alone and commits alone are open, with both facts', (t) => {
    const facts = (summaryThere, commits) => {
      const p = dispatched(t);
      if (commits) commit(p.dir, 'feat(01-01): work');
      if (summaryThere) summary(p.phaseDir, '01-01');
      const answer = completion(p);
      return [answer.state, answer.summary_exists, answer.commits_found];
    };
    assert.deepEqual(facts(true, true), ['complete', true, true]);
    assert.deepEqual(facts(true, false), ['open', true, false]);
    assert.deepEqual(facts(false, true), ['open', false, true]);
  });

  test('commits count on the branch of the dispatch only, and only from the last hour', (t) => {
    const p = dispatched(t);
    const main = git(p.dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
    summary(p.phaseDir, '01-01');
    const empty = (subject, env) => git(p.dir, ['commit', '-q', '--allow-empty', '-m', subject], env);
    const hoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    empty('feat(01-01): two hours old', { GIT_AUTHOR_DATE: hoursAgo, GIT_COMMITTER_DATE: hoursAgo });
    assert.equal(completion(p).commits_found, false);
    git(p.dir, ['checkout', '-q', '-b', 'elsewhere']);
    empty('feat(01-01): on another branch');
    assert.equal(completion(p).commits_found, false);
    git(p.dir, ['checkout', '-q', main]);
    empty('feat(01-01): on the branch of the dispatch');
    git(p.dir, ['checkout', '-q', 'elsewhere']);
    assert.equal(completion(p).commits_found, true);
  });

  test('a commit scope that cannot be resolved exits 69 and is never complete', (t) => {
    const p = dispatched(t);
    summary(p.phaseDir, '01-01');
    // The stored branch no longer exists.
    const value = record(p.planning, p.run);
    value.state.dispatches['01-01'].branch = 'gone-branch';
    fs.writeFileSync(path.join(p.planning, 'runs', `${p.run}.json`), JSON.stringify(value));
    const result = cli(p.dir, ['check', 'plan-completion', '--run', p.run, '--plan', '01-01']);
    assert.equal(result.exitCode, 69, result.stderr);
    assert.equal(result.json.state, 'unavailable');
  });

  test('no dispatch record, a plan that is not indexed, and an index error are unknown with three reasons', (t) => {
    const p = project(t, { plans: ['01-01', '01-02'] });
    const run = start(p.dir, '01').run;
    ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-01']);
    const ask = (plan) => ok(p.dir, ['check', 'plan-completion', '--run', run, '--plan', plan]);
    const noRecord = ask('01-02');
    // The record is asked before the index (design rows 24 and 25): without a dispatch both would be "no record".
    ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-09']);
    const notIndexed = ask('01-09');
    // A second folder of the same phase makes the index answer with an error.
    fs.mkdirSync(path.join(p.planning, 'phases', '01-y'));
    const broken = ask('01-01');
    const answers = [noRecord, notIndexed, broken];
    assert.deepEqual(answers.map((a) => a.state), ['unknown', 'unknown', 'unknown']);
    assert.equal(new Set(answers.map((a) => a.reason)).size, 3, JSON.stringify(answers));
  });

  for (const [phase, plan, short] of [['01', '01-01', '01'], ['3A', '3A-02', '02'], ['23.1', '23.1-04', '04']]) {
    for (const [label, name] of [['the plan id', plan], ['the plan number', short]]) {
      test(`plan ${plan}: a SUMMARY named by ${label} counts for both probes exactly as the plan index counts it`, (t) => {
        const p = dispatched(t, { phase, plans: [plan] });
        commit(p.dir, `feat(${plan}): work`);
        summary(p.phaseDir, name);
        const entry = ok(p.dir, ['phase-plan-index', phase]).plans.find((e) => e.id === plan);
        assert.ok(entry, `the index lists ${plan}`);
        const answer = completion(p, plan);
        assert.equal(answer.summary_exists, entry.has_summary);
        assert.equal(answer.state, entry.has_summary ? 'complete' : 'open');
        assert.equal(progress(p, plan).stalled, false);
        if (name === plan) assert.equal(entry.has_summary, true);
      });
    }
  }
});

describe('#7879: progress of a dispatched plan', () => {
  test('a commit one minute under the stall limit is not stalled; at and over the limit it is', (t) => {
    const stalled = (minutes) => {
      const p = dispatched(t, { config: { executor: { stall_threshold_minutes: 10 } } });
      setDispatchTime(p.planning, p.run, '01-01', new Date(Date.now() - 60 * 60 * 1000).toISOString());
      commit(p.dir, 'feat(01-01): work', new Date(Date.now() - minutes * 60 * 1000).toISOString());
      const answer = progress(p);
      assert.equal(answer.last_plan_commit, git(p.dir, ['rev-parse', 'HEAD']).stdout.trim());
      return answer.stalled;
    };
    assert.deepEqual([stalled(9), stalled(10), stalled(11)], [false, true, true]);
  });

  test('a commit on another branch counts for a harness worktree only', (t) => {
    const p = dispatched(t);
    git(p.dir, ['checkout', '-q', '-b', 'other']);
    commit(p.dir, 'feat(01-01): work');
    const harness = ok(p.dir, ['check', 'plan-progress', '--run', p.run, '--plan', '01-01', '--harness-worktree']);
    assert.equal(harness.last_plan_commit, git(p.dir, ['rev-parse', 'HEAD']).stdout.trim());
    assert.equal(progress(p).last_plan_commit, null);
  });

  test('a plan with no commit reports none', (t) => {
    const p = dispatched(t);
    const answer = progress(p);
    assert.equal(answer.last_plan_commit, null);
    assert.equal(answer.stalled, false);
    assert.equal(answer.last_branch_commit, git(p.dir, ['rev-parse', 'HEAD']).stdout.trim());
  });
});

describe('#7879: the dispatch record', () => {
  test('two plans have their own times, and a second dispatch replaces the first', (t) => {
    const p = dispatched(t, { plans: ['01-01', '01-02'] });
    setDispatchTime(p.planning, p.run, '01-01', '2026-03-01T10:00:00.000Z');
    setDispatchTime(p.planning, p.run, '01-02', '2026-03-01T11:00:00.000Z');
    summary(p.phaseDir, '01-01', { status: 'blocked', at: '2026-03-01T10:30:00.000Z' });
    summary(p.phaseDir, '01-02', { status: 'blocked', at: '2026-03-01T10:30:00.000Z' });
    assert.equal(completion(p, '01-01').summary_is_new, true);
    assert.equal(completion(p, '01-02').summary_is_new, false);
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', '01-01']);
    assert.notEqual(at(p, '01-01'), '2026-03-01T10:00:00.000Z');
    assert.equal(at(p, '01-02'), '2026-03-01T11:00:00.000Z');
    assert.equal(completion(p, '01-01').summary_is_new, false);
  });

  test('a detached HEAD is stored as HEAD, and both probes answer', (t) => {
    const p = project(t);
    git(p.dir, ['checkout', '-q', '--detach']);
    const run = start(p.dir, '01').run;
    const stored = ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-01']);
    assert.equal(stored.branch, 'HEAD');
    assert.equal(completion({ ...p, run }).state, 'open');
    assert.equal(progress({ ...p, run }).stalled, false);
  });

  test('an unborn HEAD is stored as HEAD; its commit scope is unavailable, and progress has no commit', (t) => {
    const p = project(t, { git: false });
    git(p.dir, ['init', '-q']);
    const run = start(p.dir, '01').run;
    assert.equal(ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-01']).branch, 'HEAD');
    const done = cli(p.dir, ['check', 'plan-completion', '--run', run, '--plan', '01-01']);
    // The resolver answers an unborn branch with exit 69 (`git-failed:rev-parse`).
    assert.equal(done.exitCode, 69, done.stderr);
    assert.equal(done.json.state, 'unavailable', done.stdout);
    assert.equal(progress({ ...p, run }).last_plan_commit, null);
  });

  test('20 processes record 20 plans at once', async (t) => {
    const plans = Array.from({ length: 20 }, (_, i) => `01-${String(i + 1).padStart(2, '0')}`);
    const p = project(t, { plans });
    const run = start(p.dir, '01').run;
    const results = await Promise.all(plans.map((plan) => runSeamAsync(
      process.execPath, [TOOLS_PATH, 'run', 'dispatch', '--run', run, '--plan', plan], { cwd: p.dir, env: environment({}) })));
    assert.deepEqual(results.map((r) => r.exitCode), plans.map(() => 0));
    assert.deepEqual(Object.keys(record(p.planning, run).state.dispatches).sort(), plans);
  });
});
