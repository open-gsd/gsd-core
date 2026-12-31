'use strict';

// Trust boundary of the "Reviewed or maintainer" workflow (#5607). It reads untrusted PR data under
// `pull_request_target`, which runs with the BASE repository's context, so: it checks out the BASE sha (never the PR
// head or merge ref) with no persisted credentials, its token is read-only, no `run:` script interpolates `${{ }}`
// (PR-controlled values reach shell only through `env:`), bot reviewers are never looked up for a role, a failed role
// lookup is reported, the policy script runs from the checked-out base, queue runs do not share a concurrency group,
// it executes nothing on `merge_group`, and it is not yet a required status check on any committed ruleset. The
// workflow and each ruleset are parsed (js-yaml, JSON). Was tests/reviewed-or-maintainer-workflow.test.cjs.
//
// #7945: GitHub keeps one check for each run, so a `pull_request_review` run added a second check of the same name.
// The workflow has no review trigger now. Two helpers replace it: reviewed-or-maintainer-review-event.yml records
// the review event (no permissions, no checkout), and reviewed-or-maintainer-rerun.yml (`workflow_run`, from the
// default branch) reruns the `pull_request_target` runs of that commit, which replaces their checks. A `commented`
// review is skipped, and so is the rerun of a skipped run. The rerun group is on the job, and it never cancels.

const JOB = 'reviewed-or-maintainer';
const REVIEW_EVENT = '.github/workflows/reviewed-or-maintainer-review-event.yml';
const RERUN = '.github/workflows/reviewed-or-maintainer-rerun.yml';

// Runs `fn({ doc, job, triggers })` on the parsed workflow, or names why it cannot be parsed.
const onWorkflow = (fn) => (text) => {
  let doc;
  try {
    doc = require('js-yaml').load(text);
  } catch (err) {
    return `not valid YAML: ${err.message}`;
  }
  const job = doc && doc.jobs && doc.jobs[JOB];
  if (!job) return `no ${JOB} job`;
  return fn({ doc, job, triggers: doc.on ?? doc[true] ?? {} });
};
// The steps that are mappings (a null or scalar entry cannot throw a later property read).
const stepsOf = (job) => (Array.isArray(job.steps) ? job.steps.filter((step) => step && typeof step === 'object') : []);
const stepNamed = (job, name) => stepsOf(job).find((step) => step.name === name);
const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Runs `fn({ doc, jobs, job, triggers })` on a parsed helper workflow, which has exactly one job.
const onHelper = (fn) => (text) => {
  let doc;
  try {
    doc = require('js-yaml').load(text);
  } catch (err) {
    return `not valid YAML: ${err.message}`;
  }
  const jobs = doc && isMapping(doc.jobs) ? Object.values(doc.jobs) : [];
  if (jobs.length !== 1 || !isMapping(jobs[0])) return `expected one job, found ${jobs.length}`;
  return fn({ doc, job: jobs[0], triggers: doc.on ?? doc[true] ?? {} });
};

// A skipped or forgiven step would leave the workflow green while it does nothing.
const everyStepRuns = ({ job }) => [job, ...stepsOf(job)].every((part) => part['continue-on-error'] === undefined)
  && stepsOf(job).every((step) => step.if === undefined);

// The `name:` the rerun workflow must listen for. null when the file is absent or does not parse: that is already a
// finding of the review-event document.
function workflowName(text) {
  try {
    const doc = require('js-yaml').load(text);
    return doc && typeof doc.name === 'string' ? doc.name : null;
  } catch {
    return null;
  }
}

function checkHelpers(ctx) {
  const reviewEvent = ctx.doc(REVIEW_EVENT);
  reviewEvent
    .satisfies(onHelper(({ doc }) => typeof doc.name === 'string' || 'no name'), 'the review-event workflow needs a name for workflow_run to listen for')
    .satisfies(onHelper(({ triggers }) => same(triggers, { pull_request_review: { types: ['submitted', 'dismissed'] } }) || `on: ${JSON.stringify(triggers)}`),
      'the review-event workflow must trigger on submitted and dismissed reviews only')
    .satisfies(onHelper(({ job }) => job.if === "github.event.review.state != 'commented'" || `if: ${JSON.stringify(job.if)}`),
      'the review-event job must skip a commented review, and only that')
    .satisfies(onHelper(({ doc, job }) => (same(doc.permissions, {}) && job.permissions === undefined) || 'it has a permissions grant'),
      'the review-event workflow must have no permissions')
    .satisfies(onHelper(({ job }) => (job.uses === undefined && stepsOf(job).every((step) => step.uses === undefined)) || 'it uses an action or a reusable workflow'),
      'the review-event workflow must check out nothing and use no action')
    .satisfies(onHelper(({ job }) => stepsOf(job).every((step) => typeof step.run !== 'string' || !step.run.includes('${{'))),
      'no run: script of the review-event workflow may interpolate a ${{ }} expression')
    .satisfies(onHelper(({ job }) => (typeof job.name === 'string' && job.name !== 'Reviewed or maintainer') || `job name: ${JSON.stringify(job.name)}`),
      'the review-event job must not report a check named Reviewed or maintainer')
    .satisfies(onHelper(everyStepRuns), 'no step of the review-event workflow may have if: or continue-on-error');

  const name = workflowName(reviewEvent.text);
  ctx.doc(RERUN)
    .satisfies(onHelper(({ triggers }) => Object.keys(triggers).join(',') === 'workflow_run' || `triggers: ${Object.keys(triggers).join(',')}`),
      'the rerun workflow must trigger on workflow_run only')
    .satisfies(onHelper(({ triggers }) => name === null || same(triggers.workflow_run && triggers.workflow_run.workflows, [name]) || `workflows: ${JSON.stringify(triggers.workflow_run && triggers.workflow_run.workflows)}`),
      'the rerun workflow must listen for the name of the review-event workflow')
    .satisfies(onHelper(({ triggers }) => same(triggers.workflow_run && triggers.workflow_run.types, ['completed']) || 'types changed'),
      'the rerun workflow must listen for completed only')
    .satisfies(onHelper(({ triggers }) => Object.keys(triggers.workflow_run || {}).every((key) => key === 'workflows' || key === 'types') || 'it has a filter'),
      'the rerun workflow must have no branches filter (a review on any head branch counts)')
    .satisfies(onHelper(({ job }) => job.if === "github.event.workflow_run.conclusion != 'skipped'" || `if: ${JSON.stringify(job.if)}`),
      'the rerun job must skip a skipped review-event run, and only that')
    .satisfies(onHelper(({ doc, job }) => {
      const effective = job.permissions !== undefined ? job.permissions : doc.permissions;
      const top = same(doc.permissions, {});
      return (top && isMapping(effective) && same(Object.entries(effective).sort(), [['actions', 'write'], ['contents', 'read']]))
        || `permissions: ${JSON.stringify(doc.permissions)}, job: ${JSON.stringify(job.permissions)}`;
    }), 'the rerun job must have exactly actions: write and contents: read, and the workflow none')
    .satisfies(onHelper(({ job }) => {
      const checkouts = stepsOf(job).filter((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'));
      if (checkouts.length !== 1) return `${checkouts.length} checkout steps`;
      const options = checkouts[0].with || {};
      if (options.ref !== undefined || options.repository !== undefined) return 'it names a ref or a repository';
      if (options['sparse-checkout'] !== 'scripts') return 'the checkout is not limited to scripts';
      return options['persist-credentials'] === false || 'credentials are persisted';
    }), 'the rerun job must check out the scripts of the default branch only, never a PR ref, with no persisted credentials')
    .satisfies(onHelper(({ job }) => stepsOf(job).every((step) => typeof step.uses !== 'string' || /@[0-9a-f]{40}$/.test(step.uses))),
      'actions of the rerun workflow must be pinned to a full commit sha')
    .satisfies(onHelper(({ job }) => stepsOf(job).every((step) => typeof step.run !== 'string' || !step.run.includes('${{'))),
      'no run: script of the rerun workflow may interpolate a ${{ }} expression')
    .satisfies(onHelper(({ job }) => {
      const step = stepsOf(job).find((candidate) => candidate.run === 'node scripts/ci-review-check-rerun.cjs');
      if (!step) return 'no step runs the script';
      const env = step.env || {};
      return (env.HEAD_SHA === '${{ github.event.workflow_run.head_sha }}' && env.GH_REPO === '${{ github.repository }}' && env.GH_TOKEN === '${{ github.token }}')
        || `env: ${JSON.stringify(env)}`;
    }), 'the rerun job must run scripts/ci-review-check-rerun.cjs with the head sha, repository and token from env')
    .satisfies(onHelper(({ doc, job }) => {
      const concurrency = job.concurrency || {};
      return (doc.concurrency === undefined && /github\.event\.workflow_run\.head_sha/.test(String(concurrency.group))
        && concurrency['cancel-in-progress'] === false)
        || `workflow: ${JSON.stringify(doc.concurrency)}, job: ${JSON.stringify(job.concurrency)}`;
    }), 'the rerun job must be grouped by head sha at the job level, and a rerun loop must never be cancelled')
    .satisfies(onHelper(({ job }) => job['timeout-minutes'] === 30 || `timeout-minutes: ${job['timeout-minutes']}`), 'the rerun job needs its 30 minute timeout')
    .satisfies(onHelper(everyStepRuns), 'no step of the rerun workflow may have if: or continue-on-error');
}

module.exports = {
  id: 'reviewed-or-maintainer-workflow',
  issue: '#5607',
  check(ctx) {
    checkHelpers(ctx);
    ctx.doc('.github/workflows/reviewed-or-maintainer.yml')
      .satisfies(onWorkflow(({ job }) => job.name === 'Reviewed or maintainer' || `named ${JSON.stringify(job.name)}`), 'the job must be named for the status context it reports')
      .satisfies(onWorkflow(({ triggers }) => {
        const keys = Object.keys(triggers).sort().join(',');
        if (keys !== 'merge_group,pull_request_target') return `triggers: ${keys}`;
        const queue = triggers.merge_group;
        if (!queue || typeof queue !== 'object') return 'merge_group has no configuration';
        return JSON.stringify(queue.types) === '["checks_requested"]' || 'merge_group types changed';
      }), 'the workflow must trigger on target and merge_group events only (a review run adds a second check, #7945)')
      .satisfies(onWorkflow(({ triggers }) => !Object.prototype.hasOwnProperty.call(triggers, 'pull_request')), 'the plain pull_request trigger, whose workflow file the PR controls, must never be used')
      .satisfies(onWorkflow(({ doc, job }) => {
        if (!doc.permissions || typeof doc.permissions !== 'object') return 'no top-level permissions block';
        for (const [scope, level] of Object.entries(doc.permissions)) {
          if (!['read', 'none'].includes(level)) return `${scope}: ${level} is a write scope`;
        }
        return job.permissions === undefined || 'a job-level permissions block would replace the read-only default';
      }), 'the token must be read-only')
      .satisfies(onWorkflow(({ job }) => job.if === "github.event_name != 'merge_group'" || `if: ${job.if}`), 'the job must be skipped on merge_group')
      .satisfies(onWorkflow(({ job }) => {
        const checkout = stepsOf(job).find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'));
        if (!checkout) return 'no checkout step';
        if (!checkout.with || checkout.with.ref !== '${{ github.event.pull_request.base.sha }}') return 'checkout ref is not the base sha';
        return checkout.with['persist-credentials'] === false || 'credentials are persisted';
      }), 'the job must check out the base sha and persist no credentials')
      .satisfies(onWorkflow(({ job }) => {
        const bad = stepsOf(job).filter((step) => typeof step.uses === 'string' && !/@[0-9a-f]{40}$/.test(step.uses));
        return bad.length === 0 || bad.map((step) => step.uses).join(', ');
      }), 'actions must be pinned to a full commit sha')
      .satisfies(onWorkflow(({ job }) => {
        const bad = stepsOf(job).filter((step) => typeof step.run === 'string' && step.run.includes('${{'));
        return bad.length === 0 || bad.map((step) => `step "${step.name}"`).join(', ');
      }), 'no run: script may interpolate a ${{ }} expression')
      .satisfies(onWorkflow(({ job }) => {
        const evaluate = stepNamed(job, 'Evaluate');
        if (!evaluate || !evaluate.env) return 'no Evaluate step env';
        if (evaluate.env.PR_AUTHOR_LOGIN !== '${{ github.event.pull_request.user.login }}') return 'PR_AUTHOR_LOGIN changed';
        return evaluate.env.HEAD_SHA === '${{ steps.collect.outputs.head_sha }}' || 'HEAD_SHA is not read live in the collect step';
      }), 'PR-controlled values must reach the policy only through env')
      .satisfies(onWorkflow(({ job }) => {
        const collect = stepNamed(job, 'Collect reviews and reviewer permissions');
        if (!collect) return 'no collect step';
        if (typeof collect.run !== 'string') return 'the collect step has no run script';
        if (!collect.run.includes('[bot]')) return 'the login filter does not mention [bot]';
        return !collect.run.includes('(\\[bot\\])?$') || 'the login filter admits a [bot] suffix';
      }), 'reviewer bots must never be looked up for a role')
      .satisfies(onWorkflow(({ job }) => {
        const collect = stepNamed(job, 'Collect reviews and reviewer permissions');
        if (!collect || typeof collect.run !== 'string') return 'no collect step run script';
        return collect.run.includes('::warning::') || 'no ::warning::';
      }), 'a failed role lookup must be reported, not silently turned into no approval')
      .satisfies(onWorkflow(({ job }) => {
        const evaluate = stepNamed(job, 'Evaluate');
        return (evaluate && evaluate.run === 'node scripts/reviewed-or-maintainer-policy.cjs') || `run: ${evaluate && evaluate.run}`;
      }), 'the policy script must run from the checked-out base, not a PR path')
      .satisfies(onWorkflow(({ doc }) => {
        const group = doc.concurrency && doc.concurrency.group;
        if (typeof group !== 'string') return 'no concurrency group';
        if (!/github\.event\.pull_request\.number \|\| github\.ref/.test(group)) return 'queue runs share a group';
        return /github\.event_name/.test(group) || 'event types cancel each other';
      }), 'queue runs must not share one concurrency group, and event types must not cancel each other');

    for (const rel of ctx.list('.github/rulesets', '.json', 'the committed rulesets are what the required-check rule is read from')) {
      if (rel.split('/').length !== 3) continue; // the test read the directory without descending
      ctx.doc(rel).satisfies((text) => {
        let spec;
        try {
          spec = JSON.parse(text);
        } catch (err) {
          return `not valid JSON: ${err.message}`;
        }
        if (!spec || !Array.isArray(spec.rules)) return 'no rules array';
        for (const rule of spec.rules) {
          if (!rule || typeof rule !== 'object') return 'a rule that is not an object';
          if (rule.type !== 'required_status_checks') continue;
          if (!(rule.parameters && Array.isArray(rule.parameters.required_status_checks))) return 'a required_status_checks rule without its checks list';
          if (rule.parameters.required_status_checks.some((check) => !check || typeof check !== 'object')) return 'a required status check that is not an object';
          if (rule.parameters.required_status_checks.some((check) => check.context === 'Reviewed or maintainer')) return 'requires it';
        }
        return true;
      }, 'Reviewed or maintainer must not be a required status check before the trial');
    }
  },
};
