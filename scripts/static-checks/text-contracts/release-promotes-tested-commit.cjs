'use strict';

// release.yml promotes a tested commit instead of re-running the unit suite (#7650, recurrence of #5421), read from the
// parsed YAML: no job runs the suite; release-gate runs scripts/release-verdict.cjs, exposes its sha and cannot fail
// softly; the install smoke, rc and finalize sit behind it and use that sha; rc and finalize refuse a moved branch and
// an incomplete version stamp before they publish and push tags only atomically with the branch; no job or step carries timeout-minutes, which could cancel between
// npm publish and the GitHub Release; and start-hotfix-tests starts a Tests run for a hotfix branch, holding actions:
// write apart from create and from every job that runs npm. A missing job is one finding that skips the checks which
// depend on it.

const { loadLib } = require('./lib/load-lib.cjs');

const WORKFLOW = '.github/workflows/release.yml';
const GATE = 'release-gate';
const GATE_SHA = '${{ needs.release-gate.outputs.sha }}';
const SMOKE_JOBS = ['install-smoke-rc', 'install-smoke-finalize'];
const PUBLISH_JOBS = ['rc', 'finalize'];
const DISPATCH_JOB = 'start-hotfix-tests';
const VERDICT_SCRIPT = 'scripts/release-verdict.cjs';
// The whole line, so that `!`, `|| true` or a bare `origin/` head (which a tag of that name shadows) does not pass.
const VERDICT_LINE = /^node scripts\/release-verdict\.cjs --head "refs\/remotes\/origin\/\$\{?BRANCH\}?"$/;
const STAMP_CHECK = 'node scripts/sync-manifest-versions.cjs --check';
const DISPATCH = 'gh workflow run test.yml';
// Where a shell command starts: a line start, an operator or a keyword, then any VAR=value prefixes.
const AT_COMMAND = String.raw`(?:^|[;&|({!]|\b(?:if|while|then|do|else|time|exec)\s)\s*(?:[A-Za-z_]\w*=\S*\s+)*`;
const command = (body) => new RegExp(AT_COMMAND + body);
const SUITE_COMMANDS = [
  ['run-tests.cjs', /run-tests\.cjs/],
  ['npm test', command(String.raw`npm\s+(?:-\S+\s+)*(?:test|tst|t)(?![\w-])`)],
  ['npm run test', command(String.raw`npm\s+(?:-\S+\s+)*(?:run|run-script)\s+(?:-\S+\s+)*test`)],
  ['node --test', command(String.raw`node(?:\s+-\S+)*\s+--test(?![\w-])`)],
  ['c8', command(String.raw`(?:(?:npx|npm\s+exec)\s+(?:-\S+\s+)*)?(?:\S*/)?c8(?:@\S+)?(?![^\s;&|)])`)],
];
const RUNS_NPM = command(String.raw`(?:npm|npx)(?![^\s;&|)])`);
const GIT_PUSH = command(String.raw`git\s+(?:-c\s+\S+\s+)*push(?![\w-])`);
const TAGS_FLAG = /(?:^|\s)--(?:follow-)?tags(?![\w-])/;
const ATOMIC_FLAG = /(?:^|\s)--atomic(?![\w-])/;
const DISPATCH_CONDITIONS = ["inputs.action == 'create'", "needs.validate-version.outputs.is_hotfix == 'true'", '!inputs.dry_run'];
const STATUS_FUNCTIONS = ['always(', 'failure(', 'cancelled('];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const stepsOf = (job) => (isObject(job) && Array.isArray(job.steps) ? job.steps.filter(isObject) : []);
const needsOf = (job) => [].concat(job.needs || []);
const runOf = (step) => (typeof step.run === 'string' ? step.run : '');
// The shell lines of a step that execute: comments are dropped.
const commandsOf = (step) => runOf(step).split('\n').map((line) => line.trim()).filter((line) => !line.startsWith('#'));
const runs = (step, part) => commandsOf(step).some((line) => line.includes(part));
const isSoft = (node) => node['continue-on-error'] !== undefined && node['continue-on-error'] !== false;
const conditionOf = (node) => (node.if === undefined ? '' : String(node.if));

function suiteRuns(jobs) {
  for (const [name, job] of Object.entries(jobs)) {
    if (!isObject(job)) continue;
    if (isObject(job.strategy) && isObject(job.strategy.matrix) && job.strategy.matrix.shard !== undefined) return `job ${name} declares a shard matrix`;
    if (String(job.uses || '').includes('/test.yml')) return `job ${name} calls test.yml`;
    for (const [label, pattern] of SUITE_COMMANDS) {
      if (stepsOf(job).some((step) => commandsOf(step).some((line) => pattern.test(line)))) return `job ${name} runs '${label}'`;
    }
  }
  return true;
}

function timeouts(jobs) {
  for (const [name, job] of Object.entries(jobs)) {
    if (!isObject(job)) continue;
    if (job['timeout-minutes'] !== undefined) return `job ${name} sets timeout-minutes`;
    if (stepsOf(job).some((step) => step['timeout-minutes'] !== undefined)) return `a step of job ${name} sets timeout-minutes`;
  }
  return true;
}

function checkGate(doc, job) {
  const steps = stepsOf(job);
  const verdict = steps.find((step) => runs(step, VERDICT_SCRIPT));
  doc
    .satisfies(() => needsOf(job).includes('validate-version') || `needs is ${JSON.stringify(job.needs)}`, `${GATE} must need validate-version`)
    .satisfies(() => verdict !== undefined || 'no step runs it', `${GATE} must run scripts/release-verdict.cjs`)
    .satisfies(() => verdict === undefined || (verdict.if === undefined && commandsOf(verdict).some((line) => VERDICT_LINE.test(line)))
      || `the step runs ${JSON.stringify(commandsOf(verdict))}`,
    `${GATE} must run the verdict unconditionally with --head "refs/remotes/origin/$BRANCH"`)
    .satisfies(() => (isObject(job.permissions) && job.permissions.actions === 'read') || `permissions is ${JSON.stringify(job.permissions)}`,
      `${GATE} must hold actions: read to see the Tests runs`)
    .satisfies(() => !isSoft(job) || 'the job is continue-on-error', `${GATE} must not be continue-on-error: a refused release head would still publish`)
    .satisfies(() => !steps.some(isSoft) || 'a step is continue-on-error', `no ${GATE} step may be continue-on-error: a refused release head would still publish`);
  if (verdict === undefined) return;
  const expected = `\${{ steps.${verdict.id}.outputs.sha }}`;
  doc.satisfies(() => (typeof verdict.id === 'string' && isObject(job.outputs) && job.outputs.sha === expected) || `outputs is ${JSON.stringify(job.outputs)}`,
    `${GATE} must expose the verdict step's sha as its sha output`);
}

// The job cannot start unless the gate passed: it needs it, and no status function in `if` overrides that.
function checkBehindGate(doc, name, job) {
  doc
    .satisfies(() => needsOf(job).includes(GATE) || `needs is ${JSON.stringify(job.needs)}`, `${name} must need ${GATE}`)
    .satisfies(() => !STATUS_FUNCTIONS.some((fn) => conditionOf(job).includes(fn)) || `if: ${conditionOf(job)}`,
      `${name} must not use a status function in if, which would run it after a failed ${GATE}`);
}

// The if block opened by `[ "$(git rev-parse HEAD)" != "$NAME" ]` (either operand order) must reach `exit 1`: an
// equality test, a negation or an exit outside that block does not count.
function exitsOnMismatch(lines, name) {
  const head = String.raw`"\$\(git rev-parse HEAD\)"`;
  const sha = String.raw`"\$\{?${name}\}?"`;
  const test = String.raw`(?:${head} != ${sha}|${sha} != ${head})`;
  const opening = new RegExp(String.raw`^if (?:\[ ${test} \]|\[\[ ${test} \]\]); then$`);
  const at = lines.findIndex((line) => opening.test(line));
  if (at === -1) return false;
  const body = lines.slice(at + 1);
  const end = body.findIndex((line) => /^(?:fi|else|elif)\b/.test(line));
  return end !== -1 && body.slice(0, end).includes('exit 1');
}

// The compare is the first command of the job, reads the gate's sha from env and exits non-zero on a mismatch.
function comparesGatedCommit(step) {
  if (step === undefined || step.if !== undefined || isSoft(step) || !isObject(step.env)) return false;
  return Object.keys(step.env).some((key) => step.env[key] === GATE_SHA && /^\w+$/.test(key) && exitsOnMismatch(commandsOf(step), key));
}

// The executed `git push` commands of the steps that push tags, one per command of a line.
const tagPushes = (steps) => steps.flatMap(commandsOf)
  .flatMap((line) => line.replace(/\s#.*$/, '').split(/&&|\|\||[;|]/))
  .filter((part) => GIT_PUSH.test(part) && TAGS_FLAG.test(part));

function checkPublishJob(doc, name, job) {
  const steps = stepsOf(job);
  const pushes = tagPushes(steps);
  const first = steps.find((step) => step.run !== undefined);
  const stampAt = steps.findIndex((step) => commandsOf(step).includes(STAMP_CHECK) && step.if === undefined && !isSoft(step));
  const bumpAt = steps.reduce((last, step, at) => (runs(step, 'npm version ') ? at : last), -1);
  const publishAt = steps.findIndex((step) => runs(step, 'npm publish') || runs(step, 'git push'));
  doc
    .satisfies(() => comparesGatedCommit(first) || `the first run step is ${JSON.stringify(first && first.name)}`,
      `${name} must compare HEAD with ${GATE}'s sha, and fail on a mismatch, before any other command`)
    .satisfies(() => (stampAt !== -1 && stampAt > bumpAt && (publishAt === -1 || stampAt < publishAt))
      || `the check is step ${stampAt}, the version bump is step ${bumpAt}, the first publish or push is step ${publishAt}`,
    `${name} must run '${STAMP_CHECK}' after the version bump and before publishing`)
    .satisfies(() => (pushes.length > 0 && pushes.every((push) => ATOMIC_FLAG.test(push))) || `the tag pushes are ${JSON.stringify(pushes.map((push) => push.trim()))}`,
      `${name} must push its tags with git push --atomic, so no tag is pushed when the branch is refused`);
}

const grantsActionsWrite = (permissions) => permissions === 'write-all' || (isObject(permissions) && permissions.actions === 'write');

// create and every job that runs npm (and so third-party install scripts) must not be able to start workflows.
function checkWriteScope(doc, workflow) {
  doc.satisfies(() => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (!isObject(job) || !grantsActionsWrite(job.permissions === undefined ? workflow.permissions : job.permissions)) continue;
      if (name === 'create' || stepsOf(job).some((step) => commandsOf(step).some((line) => RUNS_NPM.test(line)))) return `job ${name} holds it`;
    }
    return true;
  }, 'create, and any job that runs npm, must not hold actions: write');
}

// The conjuncts of an `&&` condition, in any order; anything else (a negation, an `||`) is not in the list.
function sameConjuncts(condition, expected) {
  const found = condition.trim().replace(/^\$\{\{(.*)\}\}$/s, '$1').split('&&').map((part) => part.trim());
  return found.length === expected.length && expected.every((part) => found.includes(part));
}

function checkDispatch(doc, job) {
  const steps = stepsOf(job);
  const step = steps.find((candidate) => runs(candidate, DISPATCH));
  const permissions = isObject(job.permissions) ? Object.entries(job.permissions) : [];
  doc
    .satisfies(() => ['validate-version', 'create'].every((name) => needsOf(job).includes(name)) || `needs is ${JSON.stringify(job.needs)}`,
      `${DISPATCH_JOB} must need validate-version and create, so that the branch is pushed first`)
    .satisfies(() => sameConjuncts(conditionOf(job), DISPATCH_CONDITIONS) || `if: ${conditionOf(job)}`,
      `${DISPATCH_JOB} must run only for a create of a hotfix that is not a dry run`)
    .satisfies(() => (permissions.length === 1 && permissions[0][0] === 'actions' && permissions[0][1] === 'write')
      || `permissions is ${JSON.stringify(job.permissions)}`, `${DISPATCH_JOB} must hold actions: write and nothing else`)
    .satisfies(() => !steps.some((candidate) => candidate.uses !== undefined || commandsOf(candidate).some((line) => RUNS_NPM.test(line)))
      || 'it uses an action or runs npm', `${DISPATCH_JOB} must not check out or run npm`)
    .satisfies(() => step !== undefined || 'no such step', `${DISPATCH_JOB} must run '${DISPATCH}' for a hotfix branch`);
  if (step === undefined) return;
  doc
    .satisfies(() => step.if === undefined || `if: ${step.if}`, 'the dispatch step must not be conditional')
    .satisfies(() => runs(step, '--ref "$BRANCH"') || 'the step does not pass it', 'the dispatch must target the hotfix branch');
}

module.exports = {
  id: 'release-promotes-tested-commit',
  issue: '#7650',
  check(ctx, load = () => require('js-yaml')) {
    const yaml = loadLib(load, 'js-yaml');
    if (yaml.error) {
      ctx.fail(WORKFLOW, yaml.error);
      return;
    }
    const doc = ctx.doc(WORKFLOW);
    let parsed = null;
    doc.satisfies((text) => {
      let workflow;
      try {
        workflow = yaml.lib.load(text);
      } catch (err) {
        return `release.yml is not valid YAML: ${err.message}`;
      }
      if (!isObject(workflow) || !isObject(workflow.jobs)) return 'release.yml is not a workflow with a jobs mapping';
      parsed = workflow;
      return true;
    }, 'release.yml must be a workflow with a jobs mapping');
    if (parsed === null) return;
    const { jobs } = parsed;

    doc
      .satisfies(() => suiteRuns(jobs), 'no release job may run the unit suite: the release promotes a commit with a green Tests run')
      .satisfies(() => timeouts(jobs), 'release.yml must set no timeout-minutes: a cap between npm publish and the GitHub Release strands a half-published version');

    const found = (name) => {
      const job = jobs[name];
      doc.satisfies(() => isObject(job) || 'no such job', `expected a ${name} job in release.yml`);
      return isObject(job) ? job : null;
    };

    const gate = found(GATE);
    if (gate !== null) checkGate(doc, gate);
    for (const name of SMOKE_JOBS) {
      const job = found(name);
      if (job === null) continue;
      checkBehindGate(doc, name, job);
      doc.satisfies(() => (isObject(job.with) && job.with.ref === GATE_SHA) || `with is ${JSON.stringify(job.with)}`, `${name} must smoke-test the gated sha`);
    }
    for (const name of PUBLISH_JOBS) {
      const job = found(name);
      if (job === null) continue;
      checkBehindGate(doc, name, job);
      checkPublishJob(doc, name, job);
    }
    found('create');
    checkWriteScope(doc, parsed);
    const dispatch = found(DISPATCH_JOB);
    if (dispatch !== null) checkDispatch(doc, dispatch);
  },
};
