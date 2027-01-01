#!/usr/bin/env node
'use strict';

// ci-review-check-rerun.cjs — #7945: after a review, rerun the "Reviewed or
// maintainer" runs of one commit, so that the commit keeps one current result.
//
// Runs from .github/workflows/reviewed-or-maintainer-rerun.yml (workflow_run)
// against the default branch's copy of this file. HEAD_SHA comes from an event
// that a fork can cause. That is safe: a rerun uses the workflow file and base
// sha of the original run, with live review data.
//
// The runs share one concurrency group (per PR, cancel-in-progress), so they are
// rerun one at a time: each one is completed before the next one starts. All of
// them are rerun, because each run keeps its own check on the commit.
//
// A seconds-wide window remains between the head-moved check and
// `gh run rerun`: a push in that window can have its run cancelled.

const { execFile } = require('node:child_process');
const { runMain } = require('./lib/cli-exit.cjs');

const POLICY_WORKFLOW_FILE = 'reviewed-or-maintainer.yml';
const GH_TIMEOUT_MS = 30000;
// The policy job has a 3 minute limit of its own. 25 minutes holds several runs
// of it with their queue waits, and ends inside the 30 minute job.
const DEFAULT_DEADLINE_MS = 25 * 60 * 1000;
const DEFAULT_POLL_MS = 10 * 1000;
const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const RUN_FIELDS = '{id, head_sha, status, conclusion, run_attempt, created_at, head_branch, head_repo: .head_repository.full_name} | @json';

const parseRuns = (stdout) => stdout.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
// ISO-8601 timestamps of one format sort as text; the id settles a tie.
const oldestFirst = (a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id;
// The text of an error goes into the job log: one line, and no `::` that could
// read as a workflow command.
const message = (err) => (err && err.message ? err.message : String(err))
  .replace(/\s+/g, ' ')
  .replace(/:(?=:)/g, ': ')
  .trim();

/**
 * Dependency injected (`gh`, `now`, `sleep`), as ci-fix-next-rerun.cjs is.
 * @param {object} opts
 * @param {(args:string[]) => Promise<string>} opts.gh  stdout of `gh <args>`; throws on failure
 * @param {string} opts.repo      owner/repo
 * @param {string} opts.headSha   the reviewed commit
 * @param {() => number} opts.now ms clock
 * @param {(ms:number) => Promise<void>} opts.sleep
 * @param {number} opts.deadlineMs  one limit for all the waits
 * @param {number} opts.pollMs
 * @returns {Promise<{action:'done'|'skip'|'error', reason:string, rerun:string[], refused:string[],
 *   refusals:string[], runId?:string}>}  `refusals` holds the text of gh for each refused run
 */
async function rerunReviewChecks({
  gh, repo, headSha, now, sleep, deadlineMs = DEFAULT_DEADLINE_MS, pollMs = DEFAULT_POLL_MS,
}) {
  const rerun = [];
  const refused = [];
  const refusals = [];
  const result = (action, reason, extra = {}) => ({ action, reason, ...extra, rerun, refused, refusals });
  const listRuns = async (query, pages) => parseRuns(await gh([
    'api', ...pages, `repos/${repo}/actions/workflows/${POLICY_WORKFLOW_FILE}/runs?${query}&per_page=100`,
    '--jq', `.workflow_runs[] | ${RUN_FIELDS}`,
  ]));
  const readRun = async (id) => parseRuns(await gh(['api', `repos/${repo}/actions/runs/${id}`, '--jq', RUN_FIELDS]))[0];

  try {
    const deadline = now() + deadlineMs;
    // The run once it is completed with an attempt of at least `attempt`; null at the deadline.
    const completed = async (id, attempt) => {
      for (;;) {
        const run = await readRun(id);
        if (run.status === 'completed' && run.run_attempt >= attempt) return run;
        if (now() >= deadline) return null;
        await sleep(pollMs);
      }
    };

    const runs = (await listRuns(`head_sha=${headSha}&event=pull_request_target`, ['--paginate'])).sort(oldestFirst);
    if (runs.length === 0) return result('skip', 'no-run');

    for (const listed of runs) {
      const runId = String(listed.id);
      const before = await completed(runId, listed.run_attempt);
      if (!before) return result('error', 'timeout', { runId });
      // A run that waits for approval has not run; there is nothing to rerun.
      if (before.conclusion === 'action_required') continue;

      // A rerun of an old head joins the PR's concurrency group and would cancel
      // the run of a newer head. The newest run of this branch tells the head.
      const newest = (await listRuns(`event=pull_request_target&branch=${encodeURIComponent(before.head_branch)}`, []))
        .filter((run) => run.head_repo === before.head_repo)
        .sort(oldestFirst)
        .at(-1);
      if (newest && newest.head_sha !== headSha) return result('skip', 'head-moved');

      try {
        await gh(['run', 'rerun', runId]);
      } catch (err) {
        refused.push(runId);
        refusals.push(message(err));
        continue;
      }
      rerun.push(runId);
      if (!(await completed(runId, before.run_attempt + 1))) return result('error', 'timeout', { runId });
    }
    return refused.length > 0 ? result('error', 'rerun-refused') : result('done', 'rerun');
  } catch (err) {
    return result('error', `gh-failed: ${message(err)}`);
  }
}

function realGh(args) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: GH_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * @param {object} [deps]  test seams: env, gh, now, sleep, stdout, stderr
 * @returns {Promise<number>} exit code
 */
async function main(deps = {}) {
  const env = deps.env || process.env;
  const out = deps.stdout || ((s) => process.stdout.write(s));
  const errOut = deps.stderr || ((s) => process.stderr.write(s));

  const headSha = (env.HEAD_SHA || '').trim();
  if (!HEAD_SHA_PATTERN.test(headSha)) {
    errOut('::error::HEAD_SHA must be a 40-character hex sha\n');
    return 1;
  }
  const repo = (env.GH_REPO || '').trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    errOut('::error::GH_REPO must be owner/repo\n');
    return 1;
  }

  const result = await rerunReviewChecks({
    gh: deps.gh || realGh,
    repo,
    headSha,
    now: deps.now || Date.now,
    sleep: deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  });

  for (const runId of result.rerun) out(`Re-ran "Reviewed or maintainer" run ${runId}.\n`);
  result.refused.forEach((runId, i) => out(`"Reviewed or maintainer" run ${runId} was not rerun: ${result.refusals[i]}\n`));
  if (result.action === 'error') {
    // `runId` is the run of a timeout. A gh failure names no run: each refused run has its own line already.
    const named = result.reason === 'rerun-refused' ? result.refused.join(', ') : result.runId;
    errOut(`::error::"Reviewed or maintainer" was not evaluated again (${result.reason})${named ? ` on run ${named}` : ''}; push a commit.\n`);
    return 1;
  }
  if (result.action === 'skip') out(`::notice::"Reviewed or maintainer" re-run skipped (${result.reason}).\n`);
  return 0;
}

if (require.main === module) {
  runMain(main);
}

module.exports = {
  POLICY_WORKFLOW_FILE,
  DEFAULT_DEADLINE_MS,
  DEFAULT_POLL_MS,
  GH_TIMEOUT_MS,
  rerunReviewChecks,
  main,
};
