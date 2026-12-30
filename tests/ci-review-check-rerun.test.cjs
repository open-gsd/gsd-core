'use strict';

// #7945 — scripts/ci-review-check-rerun.cjs: rerun the "Reviewed or maintainer"
// runs of one commit, one at a time. The fake `gh` below holds the runs and
// their state, so order, sequence and waiting are observed on the real code.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  rerunReviewChecks, main, POLICY_WORKFLOW_FILE, DEFAULT_DEADLINE_MS, DEFAULT_POLL_MS, GH_TIMEOUT_MS,
} = require('../scripts/ci-review-check-rerun.cjs');

const REPO = 'open-gsd/gsd-core';
const FORK = 'someone/gsd-core';
const SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);

/** One run of the policy workflow. `busy` is the number of state reads before it is completed. */
function makeRun(id, extra = {}) {
  return {
    id, head_sha: SHA, status: 'completed', conclusion: 'failure', run_attempt: 1, busy: 0,
    created_at: `2026-12-30T05:00:${String(id % 60).padStart(2, '0')}Z`, head_branch: 'fix/x', head_repo: FORK, ...extra,
  };
}

/**
 * A fake `gh`. `runs` are listed `pageSize` to an output chunk, newest first (as the API does). A rerun starts a new
 * attempt that completes after `rerunBusy` reads; `inFlight` holds every rerun that is not completed.
 */
function fakeGh(runs, {
  rerunBusy = 1, refuse = [], refusal = 'HTTP 403: run cannot be rerun', pageSize = 100, fail, staleReads = 0, onRerun,
} = {}) {
  const calls = [];
  // Runs that the API still shows as before their rerun, for this many more reads.
  const stale = new Map();
  const reruns = [];
  const inFlight = new Set();
  let maxInFlight = 0;
  const line = (run) => JSON.stringify({
    id: run.id, head_sha: run.head_sha, status: run.status, conclusion: run.conclusion,
    run_attempt: run.run_attempt, created_at: run.created_at, head_branch: run.head_branch, head_repo: run.head_repo,
  });
  const gh = async (args) => {
    calls.push(args);
    if (fail && fail(args)) throw new Error('boom');
    if (args[0] === 'run' && args[1] === 'rerun') {
      const run = runs.find((r) => String(r.id) === args[2]);
      if (refuse.includes(run.id)) throw new Error(refusal);
      reruns.push(run.id);
      if (staleReads > 0) stale.set(run.id, { reads: staleReads, line: line(run) });
      if (onRerun) onRerun(runs);
      Object.assign(run, { run_attempt: run.run_attempt + 1, status: 'queued', conclusion: null, busy: rerunBusy });
      inFlight.add(run.id);
      maxInFlight = Math.max(maxInFlight, inFlight.size);
      return '';
    }
    assert.equal(args[0], 'api', `unscripted gh call: ${args.join(' ')}`);
    const url = new URL(`https://x/${args.find((a) => a.startsWith('repos/'))}`);
    const one = url.pathname.match(/\/actions\/runs\/(\d+)$/);
    if (one) {
      const run = runs.find((r) => String(r.id) === one[1]);
      const old = stale.get(run.id);
      if (old && old.reads > 0) {
        old.reads -= 1;
        return `${old.line}\n`;
      }
      if (run.status !== 'completed') {
        if (run.busy > 0) run.busy -= 1;
        else {
          Object.assign(run, { status: 'completed', conclusion: 'success' });
          inFlight.delete(run.id);
        }
      }
      return `${line(run)}\n`;
    }
    const sha = url.searchParams.get('head_sha');
    const branch = url.searchParams.get('branch');
    const listed = runs
      .filter((r) => (sha === null || r.head_sha === sha) && (branch === null || r.head_branch === branch))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const pages = [];
    for (let at = 0; at < listed.length; at += pageSize) pages.push(listed.slice(at, at + pageSize).map(line).join('\n'));
    // Without --paginate, gh returns the first page only.
    return `${(args.includes('--paginate') ? pages : pages.slice(0, 1)).join('\n')}\n`;
  };
  return Object.assign(gh, { calls, reruns, inFlight, maxInFlight: () => maxInFlight });
}

/** A clock that advances by the slept time only. */
function fakeClock() {
  let time = 0;
  const sleeps = [];
  return { sleeps, now: () => time, sleep: async (ms) => { sleeps.push(ms); time += ms; } };
}

async function run(runs, options = {}, extra = {}) {
  const gh = fakeGh(runs, options);
  const clock = fakeClock();
  const result = await rerunReviewChecks({
    gh, repo: REPO, headSha: SHA, now: clock.now, sleep: clock.sleep, deadlineMs: 1000, pollMs: 10, ...extra,
  });
  return { result, gh, clock };
}

describe('rerunReviewChecks', () => {
  test('no run for the commit: skip, and nothing is rerun', async () => {
    const { result, gh } = await run([makeRun(1, { head_sha: NEW_SHA })]);
    assert.deepEqual(result, { action: 'skip', reason: 'no-run', rerun: [], refused: [], refusals: [] });
    assert.deepEqual(gh.reruns, []);
  });

  test('every run of the commit is rerun, oldest first, one at a time', async () => {
    const { result, gh } = await run([makeRun(3), makeRun(1), makeRun(2)], { rerunBusy: 3 });
    assert.deepEqual(gh.reruns, [1, 2, 3]);
    assert.equal(gh.maxInFlight(), 1);
    assert.equal(gh.inFlight.size, 0, 'it returns only after the last rerun is completed');
    assert.deepEqual(result, { action: 'done', reason: 'rerun', rerun: ['1', '2', '3'], refused: [], refusals: [] });
  });

  test('runs on every page are rerun', async () => {
    const { gh } = await run([makeRun(1), makeRun(2), makeRun(3)], { pageSize: 1 });
    assert.deepEqual(gh.reruns, [1, 2, 3]);
  });

  test('only pull_request_target runs of this commit are listed', async () => {
    const { gh } = await run([makeRun(1)]);
    assert.ok(gh.calls[0].includes(
      `repos/${REPO}/actions/workflows/${POLICY_WORKFLOW_FILE}/runs?head_sha=${SHA}&event=pull_request_target&per_page=100`,
    ), gh.calls[0].join(' '));
  });

  test('a run that is not completed is waited for, then rerun', async () => {
    const { result, gh, clock } = await run([makeRun(1, { status: 'in_progress', conclusion: null, busy: 2 })], { rerunBusy: 0 });
    assert.deepEqual(gh.reruns, [1]);
    assert.equal(result.action, 'done');
    assert.ok(clock.sleeps.length >= 2, `slept ${clock.sleeps.length} times`);
  });

  test('a rerun that is never completed stops at the deadline, and the next run is not started', async () => {
    const { result, gh } = await run([makeRun(1), makeRun(2)], { rerunBusy: Infinity }, { deadlineMs: 50 });
    assert.deepEqual(result, { action: 'error', reason: 'timeout', runId: '1', rerun: ['1'], refused: [], refusals: [] });
    assert.deepEqual(gh.reruns, [1]);
  });

  test('a completed read of the old attempt after a rerun is waited past', async () => {
    const { result, gh } = await run([makeRun(1), makeRun(2)], { staleReads: 2 });
    assert.deepEqual(gh.reruns, [1, 2]);
    assert.equal(gh.maxInFlight(), 1);
    assert.equal(gh.inFlight.size, 0);
    assert.equal(result.action, 'done');
  });

  test('the head moves after the first rerun: the next run is not rerun', async () => {
    const push = (runs) => runs.push(makeRun(9, { head_sha: NEW_SHA }));
    const { result, gh } = await run([makeRun(1), makeRun(2)], { onRerun: push });
    assert.deepEqual(gh.reruns, [1]);
    assert.deepEqual(result, { action: 'skip', reason: 'head-moved', rerun: ['1'], refused: [], refusals: [] });
  });

  test('a listed run that is never completed stops at the deadline, and nothing is rerun', async () => {
    const stuck = makeRun(1, { status: 'in_progress', conclusion: null, busy: Infinity });
    const { result, gh } = await run([stuck, makeRun(2)], {}, { deadlineMs: 50 });
    assert.deepEqual(result, { action: 'error', reason: 'timeout', runId: '1', rerun: [], refused: [], refusals: [] });
    assert.deepEqual(gh.reruns, []);
  });

  test('a refused rerun does not stop the other runs', async () => {
    const { result, gh } = await run([makeRun(1), makeRun(2)], { refuse: [1] });
    assert.deepEqual(gh.reruns, [2]);
    assert.equal(result.action, 'error');
    assert.equal(result.reason, 'rerun-refused');
    assert.deepEqual(result.refused, ['1']);
    assert.deepEqual(result.rerun, ['2']);
  });

  test('a run that waits for approval has not run: it is skipped', async () => {
    const { result, gh } = await run([makeRun(1, { conclusion: 'action_required' }), makeRun(2)]);
    assert.deepEqual(gh.reruns, [2]);
    assert.deepEqual(result.rerun, ['2']);
  });

  test('the branch has a newer head: nothing is rerun (a rerun would cancel the newer run)', async () => {
    const { result, gh } = await run([makeRun(1), makeRun(2, { head_sha: NEW_SHA })]);
    assert.deepEqual(gh.reruns, []);
    assert.equal(result.action, 'skip');
    assert.equal(result.reason, 'head-moved');
  });

  test('a newer run for the same branch name in another repository does not count', async () => {
    const { gh } = await run([makeRun(1), makeRun(2, { head_sha: NEW_SHA, head_repo: REPO })]);
    assert.deepEqual(gh.reruns, [1]);
  });

  test('a gh failure is an error', async () => {
    const { result } = await run([makeRun(1)], { fail: (args) => args[0] === 'api' });
    assert.equal(result.action, 'error');
    assert.match(result.reason, /^gh-failed: boom/);
  });
});

describe('main()', () => {
  const baseEnv = { GH_REPO: REPO, HEAD_SHA: SHA };
  async function exec(env, runs = [], options = {}) {
    const gh = fakeGh(runs, options);
    const out = [];
    const err = [];
    const clock = fakeClock();
    const code = await main({
      env, gh, now: clock.now, sleep: clock.sleep, stdout: (s) => out.push(s), stderr: (s) => err.push(s),
    });
    return { code, out: out.join(''), err: err.join(''), gh };
  }

  for (const [label, value, ok] of [
    ['39 hex characters', 'c'.repeat(39), false],
    ['40 hex characters', 'c'.repeat(40), true],
    ['41 hex characters', 'c'.repeat(41), false],
    ['40 characters that are not hex', 'z'.repeat(40), false],
    ['nothing', '', false],
  ]) {
    test(`HEAD_SHA of ${label} is ${ok ? 'accepted' : 'refused'}`, async () => {
      const { code, err, gh } = await exec({ ...baseEnv, HEAD_SHA: value });
      assert.equal(code, ok ? 0 : 1);
      if (!ok) {
        assert.match(err, /::error::HEAD_SHA/);
        assert.equal(gh.calls.length, 0);
      }
    });
  }

  test('GH_REPO that is not owner/repo is refused', async () => {
    const { code, err, gh } = await exec({ ...baseEnv, GH_REPO: 'nope' });
    assert.equal(code, 1);
    assert.match(err, /::error::GH_REPO/);
    assert.equal(gh.calls.length, 0);
  });

  test('no run: exit 0 with a notice', async () => {
    const { code, out } = await exec(baseEnv);
    assert.equal(code, 0);
    assert.match(out, /::notice::.*no-run/);
  });

  test('a rerun: exit 0', async () => {
    const { code, out, err } = await exec(baseEnv, [makeRun(1)]);
    assert.equal(code, 0);
    assert.equal(err, '');
    assert.match(out, /run 1/);
  });

  test('a refused rerun: exit 1, and the error names the run and the way out', async () => {
    const { code, err } = await exec(baseEnv, [makeRun(41)], { refuse: [41] });
    assert.equal(code, 1);
    assert.match(err, /::error::.*41/);
    assert.match(err, /push a commit\.\n/);
    assert.doesNotMatch(err, /reopen/);
  });

  test('one run refused and a later one timed out: the error names the run that timed out', async () => {
    const { code, out, err } = await exec(baseEnv, [makeRun(41), makeRun(42)], { refuse: [41], rerunBusy: Infinity });
    assert.equal(code, 1);
    assert.match(err, /\(timeout\) on run 42;/);
    assert.match(out, /run 41 was not rerun/);
  });

  test('one run refused and a later gh failure: the error does not blame the refused run', async () => {
    const fail = (args) => args.some((arg) => arg.endsWith('/actions/runs/42'));
    const { code, out, err } = await exec(baseEnv, [makeRun(41), makeRun(42)], { refuse: [41], fail });
    assert.equal(code, 1);
    assert.match(err, /\(gh-failed: boom\); push a commit\./);
    assert.match(out, /run 41 was not rerun/);
  });

  test('a refused rerun: the text of gh is in the output, on one line and with no workflow command', async () => {
    const refusal = 'Command failed\r\n::stop-commands::x\nHTTP 403: ::::too many reruns';
    const { out } = await exec(baseEnv, [makeRun(41)], { refuse: [41], refusal });
    const line = out.split('\n').find((l) => l.includes('too many reruns'));
    assert.ok(line, out);
    assert.ok(line.includes('41') && line.includes('Command failed') && line.includes('HTTP 403'), line);
    assert.ok(!line.includes('::'), line);
    assert.ok(!line.includes('\r'), line);
  });

  test('the deadline ends inside the 30 minute job, with room for the last poll and calls', () => {
    assert.ok(DEFAULT_DEADLINE_MS + DEFAULT_POLL_MS + 5 * GH_TIMEOUT_MS < 30 * 60 * 1000);
  });
});
