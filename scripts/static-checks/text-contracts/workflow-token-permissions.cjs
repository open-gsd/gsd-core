'use strict';

// A workflow step that enables GitHub native auto-merge (`gh pr merge --auto`) calls the enablePullRequestAutoMerge
// GraphQL mutation, which needs BOTH `pull-requests: write` and `contents: write` on GITHUB_TOKEN (#5136). A
// `permissions` block resets every unlisted scope to none, so the effective permissions are checked: a job-level
// block replaces the workflow-level one. dependabot-auto-merge.yml must still be found enabling auto-merge, so the
// check cannot go vacuous. The command is found by walking tokens in linear time, so no amount of whitespace between
// `gh`, `pr` and `merge`, and no quoting of the flag, hides it; a workflow that does not parse (or is empty), or a job
// or step that is not a mapping, is a finding for that file and the other files are still checked.
// Was tests/workflow-token-permissions.test.cjs.

// #7944: `next` has a merge queue, and auto-merge armed with GITHUB_TOKEN cannot put a PR into it. So each step that
// enables auto-merge must take GH_TOKEN from the repository's bot token. ci-timeout-report.yml is the one exception:
// it may fall back to github.token, because its step also reports the missing token (HAS_BOT_TOKEN).
// dependabot-auto-merge.yml holds that token under `pull_request_target`, so its trust boundary is pinned here too:
// only that trigger, both identity conditions, no checkout or clone, no `${{ }}` in `run:`, pinned actions, and the
// token only in the arming step. It arms the examined commit only (`--match-head-commit`), and a Dependabot push that is
// not patch or minor disarms a PR that the workflow armed before.

const DEPENDABOT = '.github/workflows/dependabot-auto-merge.yml';
const BOT_TOKEN = '${{ secrets.GSD_BOT_PR_TOKEN }}';
const HAS_BOT_TOKEN = "${{ secrets.GSD_BOT_PR_TOKEN != '' }}";
const WARNED_FALLBACK = { rel: '.github/workflows/ci-timeout-report.yml', token: '${{ secrets.GSD_BOT_PR_TOKEN || github.token }}' };

const PATCH = "steps.metadata.outputs.update-type == 'version-update:semver-patch'";
const MINOR = "steps.metadata.outputs.update-type == 'version-update:semver-minor'";
const ARM_IF = `${PATCH} || ${MINOR}`;
// `!cancelled()`: a failed metadata step leaves the update type empty, and that must disarm too.
const DISARM_IF = `!cancelled() && ${PATCH.replace('==', '!=')} && ${MINOR.replace('==', '!=')}`;

const CONCURRENCY = { group: 'dependabot-auto-merge-${{ github.event.pull_request.number }}', 'cancel-in-progress': false };
// The complete scripts of the two steps that change auto-merge: substrings would pass `if false`, `or` for `and`, or a
// commented-out command. Compared line by line, with wrapped lines joined and white space collapsed.
const DISARM_RUN = [
  'set -euo pipefail',
  'armed="$(gh pr view "$PR_URL" --json autoMergeRequest,reviews --jq \'.autoMergeRequest != null and any(.reviews[]; .author.login == "github-actions")\')"',
  'if [ "$armed" = "true" ]; then',
  'gh pr merge --disable-auto "$PR_URL"',
  'echo "::notice::Auto-merge is disabled: the update is no longer patch or minor. A maintainer must examine $PR_URL."',
  'fi',
].join('\n');
const ARM_RUN = [
  'if [ "$HAS_BOT_TOKEN" != "true" ]; then',
  'echo "::error::GSD_BOT_PR_TOKEN is not set, so this workflow cannot add the PR to the merge queue. A maintainer must add $PR_URL to the queue by hand."',
  'exit 1',
  'fi',
  'gh pr merge --auto --squash "$PR_URL" --match-head-commit "$HEAD_SHA"',
].join('\n');

const isWordChar = (ch) => ch !== undefined && /\w/.test(ch);
const startsWithWord = (token, word) => token.startsWith(word) && (token.length === word.length || !isWordChar(token[word.length]));

// True when `--auto` occurs in the text with a non-word character (or the end) after it, wherever it sits (a quoted flag too).
function hasAutoFlag(text) {
  for (let at = text.indexOf('--auto'); at !== -1; at = text.indexOf('--auto', at + 1)) {
    if (!isWordChar(text[at + '--auto'.length])) return true;
  }
  return false;
}

// A wrapped `gh pr merge \` line is one command: the backslash, the newline and the whitespace after it become one
// space. Only the end of the current line is looked at, and the parts are joined once, so the work is linear.
function joinWrapped(run) {
  const out = [];
  let parts = [];
  let carrying = false;
  for (const line of run.split('\n')) {
    if (carrying && line.trim() === '') continue;
    const piece = carrying ? line.trimStart() : line;
    // The backslash must be the last character before the newline (a carriage return before it aside): `\ ` is an escaped space.
    const body = piece.endsWith('\r') ? piece.slice(0, -1) : piece;
    if (body.endsWith('\\')) {
      parts.push(`${body.slice(0, -1)} `);
      carrying = true;
    } else {
      parts.push(piece);
      out.push(parts.join(''));
      parts = [];
      carrying = false;
    }
  }
  if (carrying) out.push(parts.join(''));
  return out.join('\n');
}

// The whitespace-separated tokens of a text (any `\s` character separates, as in the old pattern), each with the
// line it is on; only `\n` ends a line.
function tokensWithLines(text) {
  const tokens = [];
  let line = 0;
  let current = '';
  const flush = () => {
    if (current !== '') tokens.push({ text: current, line });
    current = '';
  };
  for (const ch of text) {
    if (ch === '\n') {
      flush();
      line += 1;
    } else if (/\s/.test(ch)) {
      flush();
    } else {
      current += ch;
    }
  }
  flush();
  return tokens;
}

// `gh pr merge ... --auto`: three consecutive tokens, then `--auto` on the same line as `merge`.
function enablesAutoMerge(run) {
  const tokens = tokensWithLines(joinWrapped(run));
  // autoFrom[j]: a `--auto` flag in token j or in a later token on the same line, computed once from the end.
  const autoFrom = new Array(tokens.length + 1).fill(false);
  for (let j = tokens.length - 1; j >= 0; j--) {
    const sameLineNext = j + 1 < tokens.length && tokens[j + 1].line === tokens[j].line;
    autoFrom[j] = hasAutoFlag(tokens[j].text) || (sameLineNext && autoFrom[j + 1]);
  }
  for (let i = 0; i + 2 < tokens.length; i++) {
    // The old pattern had no boundary before `gh`: any token that ends with it (xgh, my_gh, /usr/bin/gh) counts.
    if (!(tokens[i].text.endsWith('gh') && tokens[i + 1].text === 'pr' && startsWithWord(tokens[i + 2].text, 'merge'))) continue;
    // `--auto` glued to `merge` itself, or in a later token of the same line.
    if (hasAutoFlag(tokens[i + 2].text.slice('merge'.length))) return true;
    if (i + 3 < tokens.length && tokens[i + 3].line === tokens[i + 2].line && autoFrom[i + 3]) return true;
  }
  return false;
}

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const armsAutoMerge = (step) => isMapping(step) && typeof step.run === 'string' && enablesAutoMerge(step.run);
const envOf = (step) => (isMapping(step.env) ? step.env : {});
const stepsOf = (job) => (isMapping(job) && Array.isArray(job.steps) ? job.steps.filter(isMapping) : []);

// What is wrong with the token of one step that enables auto-merge, or null.
function armingTokenProblem(rel, step) {
  const env = envOf(step);
  if (env.GH_TOKEN === BOT_TOKEN) return null;
  if (rel === WARNED_FALLBACK.rel && env.GH_TOKEN === WARNED_FALLBACK.token
    && env.HAS_BOT_TOKEN === HAS_BOT_TOKEN && step.run.includes('"$HAS_BOT_TOKEN"')) return null;
  return `GH_TOKEN must be ${BOT_TOKEN} (has ${JSON.stringify(env.GH_TOKEN)}): GITHUB_TOKEN cannot add a PR to a merge queue`;
}

// Runs `fn(workflow)` on the parsed dependabot workflow. A file that does not parse is already a finding.
const onDependabot = (fn) => (text) => {
  const parsed = parse(text);
  if (parsed.error || !isMapping(parsed.workflow) || !isMapping(parsed.workflow.jobs)) return true;
  return fn(parsed.workflow);
};
const jobsOf = (workflow) => Object.values(workflow.jobs).filter(isMapping);
const allSteps = (workflow) => jobsOf(workflow).flatMap(stepsOf);
const runs = (step, pattern) => typeof step.run === 'string' && pattern.test(joinWrapped(step.run));
const flat = (condition) => String(condition).trim().replace(/\s+/g, ' ');

const linesOf = (run) => joinWrapped(String(run)).split('\n').map((line) => line.trim().replace(/\s+/g, ' ')).filter(Boolean).join('\n');
const runsExactly = (step, script) => step['continue-on-error'] === undefined && linesOf(step.run) === script;

// true when every one of `steps` has exactly this `if:`; else the first one that differs.
const allHave = (steps, condition) => {
  const bad = steps.find((step) => flat(step.if) !== condition);
  return bad === undefined || `step "${bad.name}" has if: ${JSON.stringify(bad.if)}`;
};

// The clauses that pin when the dependabot workflow approves, arms and disarms, and what it may fetch.
function checkDependabotSteps(doc) {
  const approvals = (workflow) => allSteps(workflow).filter((step) => runs(step, /\bgh pr review\b.*--approve/));
  const disarms = (workflow) => allSteps(workflow).filter((step) => runs(step, /\bgh pr merge\b.*--disable-auto\b/));
  const arms = (workflow) => allSteps(workflow).filter(armsAutoMerge);
  doc
    .satisfies(onDependabot((workflow) => (approvals(workflow).length > 0 ? allHave(approvals(workflow), ARM_IF) : 'no approval step')),
      'the approval step must run for patch and minor updates only')
    // With no arming step the job count check reports the workflow.
    .satisfies(onDependabot((workflow) => allHave(arms(workflow), ARM_IF)), 'the arming step must run for patch and minor updates only')
    .satisfies(onDependabot((workflow) => (disarms(workflow).length > 0 ? allHave(disarms(workflow), DISARM_IF) : 'no disarm step')),
      'an update that is not patch or minor must disarm auto-merge')
    .satisfies(onDependabot((workflow) => disarms(workflow).every((step) => runsExactly(step, DISARM_RUN))),
      'the disarm step changed: it must disarm, and leave alone a PR that this workflow did not arm')
    .satisfies(onDependabot((workflow) => arms(workflow).every((step) => runsExactly(step, ARM_RUN))),
      'the arming step changed: it must fail with an ::error:: that names GSD_BOT_PR_TOKEN when the secret is empty, then arm the examined head commit only')
    .satisfies(onDependabot((workflow) => arms(workflow).every((step) => envOf(step).HEAD_SHA === '${{ github.event.pull_request.head.sha }}'
      && envOf(step).HAS_BOT_TOKEN === HAS_BOT_TOKEN)), 'the arming step must take HEAD_SHA and HAS_BOT_TOKEN from the event and the secret')
    .satisfies(onDependabot((workflow) => {
      const step = allSteps(workflow).find((candidate) => candidate.id === 'metadata');
      return Boolean(step && String(step.uses).startsWith('dependabot/fetch-metadata@') && step.if === undefined && step['continue-on-error'] === undefined);
    }), 'the fetch-metadata step must have the id metadata, and no if: and no continue-on-error')
    .satisfies(onDependabot((workflow) => jobsOf(workflow).every((job) => job['continue-on-error'] === undefined)),
      'a dependabot job must not have continue-on-error: a failed arming or disarming must show')
    .satisfies(onDependabot((workflow) => (workflow.concurrency === undefined
      && jobsOf(workflow).every((job) => JSON.stringify(job.concurrency) === JSON.stringify(CONCURRENCY)))
      || `workflow: ${JSON.stringify(workflow.concurrency)}`), 'dependabot runs must be grouped per PR at the job level, and never cancelled')
    .satisfies(onDependabot((workflow) => {
      const bad = allSteps(workflow).find((step) => typeof step.uses === 'string' && !/@[0-9a-f]{40}$/.test(step.uses));
      return bad === undefined || bad.uses;
    }), 'actions in dependabot-auto-merge.yml must be pinned to a full commit sha')
    .satisfies(onDependabot((workflow) => !allSteps(workflow).some((step) => runs(step, /\bgh\s+pr\s+checkout\b|\bgit\b.*\s(clone|fetch|pull)\b/))),
      'no run: script in dependabot-auto-merge.yml may fetch code');
}

// The places outside an arming step that name the bot token. The arming step's GH_TOKEN and HAS_BOT_TOKEN are the two
// that may (its `run:` names the secret in its message); everything else (another step, a job or workflow `env`, a `with:`) is a leak.
function botTokenElsewhere(workflow) {
  const allowed = JSON.parse(JSON.stringify(workflow));
  let armed = false;
  for (const step of jobsOf(allowed).flatMap(stepsOf).filter(armsAutoMerge)) {
    armed = true;
    delete envOf(step).GH_TOKEN;
    delete envOf(step).HAS_BOT_TOKEN;
    delete step.run; // its ::error:: names the secret; it cannot read it, since run: may not interpolate
  }
  // With no arming step the job count check reports the workflow.
  return armed && JSON.stringify(allowed).includes('GSD_BOT_PR_TOKEN');
}

// The jobs of a parsed workflow that enable auto-merge, and what is wrong with the structure.
function autoMergeJobs(workflow) {
  const jobs = [];
  const problems = [];
  if (!isMapping(workflow)) return { jobs, problems: ['the workflow is not a mapping'] };
  if (workflow.jobs === undefined || workflow.jobs === null) return { jobs, problems };
  if (!isMapping(workflow.jobs)) return { jobs, problems: ['jobs is not a mapping'] };
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (!isMapping(job)) {
      problems.push(`job "${name}" is not a mapping`);
      continue;
    }
    if (job.steps !== undefined && job.steps !== null && !Array.isArray(job.steps)) {
      problems.push(`job "${name}" has steps that are not a list`);
      continue;
    }
    const steps = job.steps || [];
    if (steps.some((step) => !isMapping(step))) problems.push(`job "${name}" has a step that is not a mapping`);
    if (steps.some(armsAutoMerge)) jobs.push([name, job]);
  }
  return { jobs, problems };
}

// The parsed workflow, or the reason it does not parse.
function parse(text) {
  try {
    return { workflow: require('js-yaml').load(text) };
  } catch (err) {
    return { error: `the workflow does not parse: ${String(err.message).split('\n')[0]}` };
  }
}

// The workflow-level or job-level block, whichever applies; null when neither is declared.
function effectivePermissions(workflow, job) {
  const declared = job.permissions !== undefined ? job.permissions : workflow.permissions;
  return declared === undefined ? null : declared;
}

module.exports = {
  id: 'workflow-token-permissions',
  issue: '#5136',
  check(ctx) {
    checkDependabotSteps(ctx.doc(DEPENDABOT));
    ctx.doc(DEPENDABOT).satisfies((text) => {
      const parsed = parse(text);
      if (parsed.error) return parsed.error;
      const found = autoMergeJobs(parsed.workflow);
      if (found.problems.length > 0) return found.problems.join('; ');
      return found.jobs.length === 1 || `found ${found.jobs.length} auto-merge job(s), expected 1`;
    }, 'dependabot-auto-merge.yml must enable auto-merge (guards against the check going vacuous)')
      .satisfies(onDependabot((workflow) => {
        const triggers = workflow.on ?? workflow[true];
        const want = { pull_request_target: { types: ['opened', 'synchronize', 'reopened'], branches: ['next'] } };
        return JSON.stringify(triggers) === JSON.stringify(want) || `on: ${JSON.stringify(triggers)}`;
      }), 'dependabot-auto-merge.yml must trigger on pull_request_target only (opened, synchronize, reopened; next), which is given the Actions secrets')
      .satisfies(onDependabot((workflow) => {
        const bad = jobsOf(workflow).filter((job) => !(typeof job.if === 'string'
          && /^\s*github\.actor == 'dependabot\[bot\]' &&\s+github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\s*$/.test(job.if)));
        return bad.length === 0 || `if: ${JSON.stringify(bad[0].if)}`;
      }), 'each dependabot job must require both the actor and the PR author to be dependabot[bot]')
      .satisfies(onDependabot((workflow) => !jobsOf(workflow).flatMap(stepsOf)
        .some((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))), 'dependabot-auto-merge.yml must not check out code')
      .satisfies(onDependabot((workflow) => !jobsOf(workflow).flatMap(stepsOf)
        .some((step) => typeof step.run === 'string' && step.run.includes('${{'))), 'no run: script in dependabot-auto-merge.yml may interpolate a ${{ }} expression')
      .satisfies(onDependabot((workflow) => !botTokenElsewhere(workflow)), 'only the step that enables auto-merge may name GSD_BOT_PR_TOKEN (the approval stays on GITHUB_TOKEN)');

    // The workflows directly under .github/workflows (the test read the directory without descending).
    const files = ctx.list('.github/workflows', '', 'the workflows are what the permissions are checked on')
      .filter((rel) => rel.split('/').length === 3 && /\.ya?ml$/.test(rel));
    for (const rel of files) {
      ctx.doc(rel).satisfies((text) => {
        const parsed = parse(text);
        if (parsed.error) return parsed.error;
        const found = autoMergeJobs(parsed.workflow);
        if (found.problems.length > 0) return found.problems.join('; ');
        for (const [name, job] of found.jobs) {
          const perms = effectivePermissions(parsed.workflow, job);
          if (!perms || typeof perms !== 'object') return `job "${name}" must declare explicit permissions`;
          if (perms.contents !== 'write') return `job "${name}" must grant contents: write (has ${JSON.stringify(perms.contents)})`;
          if (perms['pull-requests'] !== 'write') return `job "${name}" must grant pull-requests: write (has ${JSON.stringify(perms['pull-requests'])})`;
          for (const step of stepsOf(job).filter(armsAutoMerge)) {
            const problem = armingTokenProblem(rel, step);
            if (problem) return `job "${name}": ${problem}`;
          }
        }
        return true;
      }, 'a workflow must parse and its jobs must be mappings, and a job that enables native auto-merge must grant contents: write and pull-requests: write and arm it with the bot token');
    }
  },
};
