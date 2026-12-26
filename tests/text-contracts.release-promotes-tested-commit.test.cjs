'use strict';

/**
 * #7650: detection cases for the `release-promotes-tested-commit` text contract. Each case runs the contract against a
 * copy of release.yml with one clause broken (a finding) or restated in an equivalent form (no finding).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'release-promotes-tested-commit';
const WORKFLOW = '.github/workflows/release.yml';
const SHIPPED = fs.readFileSync(path.join(REPO_ROOT, ...WORKFLOW.split('/')), 'utf8');

/** The findings of this contract on a tree whose release.yml holds `text` (none when `text` is null). */
function findingsOf(t, text) {
  const root = createTempDir('gsd-release-promotes-contract-');
  t.after(() => cleanup(root));
  if (text !== null) {
    const abs = path.join(root, ...WORKFLOW.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return textContracts.run({ root, only: [CONTRACT], minContracts: 1 });
}

const edited = (edit) => {
  const workflow = yaml.load(SHIPPED);
  edit(workflow.jobs);
  return yaml.dump(workflow, { lineWidth: -1 });
};
const stepRunning = (job, part) => job.steps.find((step) => String(step.run || '').includes(part));
const without = (job, part) => { job.steps = job.steps.filter((step) => !String(step.run || '').includes(part)); };
const guardOf = (job) => stepRunning(job, 'git rev-parse HEAD');
const stampOf = (job) => stepRunning(job, 'sync-manifest-versions.cjs --check');
const dispatchOf = (jobs) => stepRunning(jobs.create, 'gh workflow run test.yml');

// [title, edit of the parsed jobs, the finding it must produce]
const BROKEN = [
  ['a step runs run-tests.cjs', (jobs) => jobs.rc.steps.push({ run: 'node scripts/run-tests.cjs --suite unit' }), /job rc runs 'run-tests\.cjs'/],
  ['a step runs npm test', (jobs) => jobs.finalize.steps.push({ run: 'npm ci\nnpm test' }), /job finalize runs 'npm test'/],
  ['a step runs an npm run test script', (jobs) => jobs.create.steps.push({ run: 'npm run test:coverage:unit:raw' }), /job create runs 'npm run test'/],
  ['a job declares a shard matrix', (jobs) => { jobs.rc.strategy = { matrix: { shard: ['1/2', '2/2'] } }; }, /job rc declares a shard matrix/],
  ['a job calls test.yml', (jobs) => { jobs.suite = { needs: 'validate-version', uses: './.github/workflows/test.yml' }; }, /job suite calls test\.yml/],
  ['a job sets timeout-minutes', (jobs) => { jobs.finalize['timeout-minutes'] = 30; }, /job finalize sets timeout-minutes/],
  ['a step sets timeout-minutes', (jobs) => { jobs.rc.steps.at(-1)['timeout-minutes'] = 15; }, /a step of job rc sets timeout-minutes/],
  ['the gate job is gone', (jobs) => { delete jobs['release-gate']; }, /expected a release-gate job/],
  ['the gate no longer needs validate-version', (jobs) => { delete jobs['release-gate'].needs; }, /release-gate must need validate-version/],
  ['the gate no longer runs the verdict script', (jobs) => without(jobs['release-gate'], 'release-verdict.cjs'), /must run scripts\/release-verdict\.cjs/],
  ['the gate loses its sha output', (jobs) => { delete jobs['release-gate'].outputs; }, /must expose the verdict step's sha/],
  ['the gate output names another step', (jobs) => { jobs['release-gate'].outputs.sha = '${{ steps.other.outputs.sha }}'; }, /must expose the verdict step's sha/],
  ['the gate loses actions: read', (jobs) => { delete jobs['release-gate'].permissions.actions; }, /must hold actions: read/],
  ['the gate job is continue-on-error', (jobs) => { jobs['release-gate']['continue-on-error'] = true; }, /release-gate must not be continue-on-error/],
  ['the verdict step is continue-on-error', (jobs) => { stepRunning(jobs['release-gate'], 'release-verdict.cjs')['continue-on-error'] = true; }, /no release-gate step may be continue-on-error/],
  ['the rc job is gone', (jobs) => { delete jobs.rc; }, /expected a rc job/],
  ['the finalize job is gone', (jobs) => { delete jobs.finalize; }, /expected a finalize job/],
  ['the create job is gone', (jobs) => { delete jobs.create; }, /expected a create job/],
  ['the rc install smoke is gone', (jobs) => { delete jobs['install-smoke-rc']; }, /expected a install-smoke-rc job/],
  ...['install-smoke-rc', 'install-smoke-finalize', 'rc', 'finalize'].flatMap((name) => [
    [`${name} does not need the gate`, (jobs) => { jobs[name].needs = ['validate-version']; }, new RegExp(`${name} must need release-gate`)],
    [`${name} runs after a failed gate`, (jobs) => { jobs[name].if = `always() && ${jobs[name].if}`; }, new RegExp(`${name} must not use a status function`)],
  ]),
  ['the install smoke tests the branch', (jobs) => { jobs['install-smoke-finalize'].with.ref = '${{ needs.validate-version.outputs.branch }}'; }, /install-smoke-finalize must smoke-test the gated sha/],
  ...['rc', 'finalize'].flatMap((name) => {
    const compare = new RegExp(`${name} must compare HEAD`);
    const stamp = new RegExp(`${name} must run 'node scripts/sync-manifest-versions\\.cjs --check'`);
    return [
      [`${name} drops the HEAD compare`, (jobs) => without(jobs[name], '!= "$GATE_SHA"'), compare],
      [`${name} runs a command before the HEAD compare`, (jobs) => jobs[name].steps.splice(1, 0, { run: 'npm ci' }), compare],
      [`${name} compares against another value`, (jobs) => { guardOf(jobs[name]).env.GATE_SHA = '${{ github.sha }}'; }, compare],
      [`${name} only warns on a moved branch`, (jobs) => { const step = guardOf(jobs[name]); step.run = step.run.replace('exit 1', 'true'); }, compare],
      [`${name} lets the HEAD compare fail softly`, (jobs) => { guardOf(jobs[name])['continue-on-error'] = true; }, compare],
      [`${name} makes the HEAD compare conditional`, (jobs) => { guardOf(jobs[name]).if = '${{ !inputs.dry_run }}'; }, compare],
      [`${name} drops the stamp check`, (jobs) => without(jobs[name], 'sync-manifest-versions.cjs --check'), stamp],
      [`${name} swallows the stamp check's exit`, (jobs) => { stampOf(jobs[name]).run += ' || true'; }, stamp],
      [`${name} checks the stamp after publishing`, (jobs) => { const step = stampOf(jobs[name]); without(jobs[name], 'sync-manifest-versions.cjs --check'); jobs[name].steps.push(step); }, stamp],
      [`${name} checks the stamp before the version bump`, (jobs) => { const step = stampOf(jobs[name]); without(jobs[name], 'sync-manifest-versions.cjs --check'); jobs[name].steps.splice(2, 0, step); }, stamp],
    ];
  }),
  ['create loses actions: write', (jobs) => { delete jobs.create.permissions.actions; }, /create must hold actions: write/],
  ['create no longer starts a Tests run', (jobs) => without(jobs.create, 'gh workflow run test.yml'), /create must run 'gh workflow run test\.yml'/],
  ['the dispatch targets the default branch', (jobs) => { const step = dispatchOf(jobs); step.run = step.run.replaceAll('--ref "$BRANCH"', ''); }, /must target the hotfix branch/],
  ['the dispatch ignores dry_run', (jobs) => { dispatchOf(jobs).if = "needs.validate-version.outputs.is_hotfix == 'true'"; }, /gated on a hotfix that is not a dry run/],
  ['the dispatch runs for every create', (jobs) => { dispatchOf(jobs).if = '!inputs.dry_run'; }, /gated on a hotfix that is not a dry run/],
];

// Equivalent spellings that must stay clean.
const EQUIVALENT = [
  ['the gate needs validate-version as a list', (jobs) => { jobs['release-gate'].needs = ['validate-version']; }],
  ['every gated job lists its needs in another order', (jobs) => { for (const name of ['rc', 'finalize']) jobs[name].needs.reverse(); }],
  ['the install smoke needs only the gate, as a string', (jobs) => { jobs['install-smoke-rc'].needs = 'release-gate'; }],
  ['continue-on-error: false on the gate', (jobs) => { jobs['release-gate']['continue-on-error'] = false; }],
  ['a comment line in a step names npm test', (jobs) => jobs.rc.steps.push({ run: '# npm test runs in test.yml\ntrue' })],
];

describe('release-promotes-tested-commit contract (#7650)', () => {
  test('the real release.yml satisfies the contract', () => {
    assert.deepEqual(textContracts.run({ root: REPO_ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  test('the round trip through the YAML dumper stays clean', (t) => {
    assert.deepEqual(findingsOf(t, edited(() => {})), []);
  });

  for (const [title, edit, expected] of BROKEN) {
    test(`${title}: finding`, (t) => {
      const findings = findingsOf(t, edited(edit));
      assert.ok(findings.some((f) => expected.test(f.message)), `expected ${expected}, got ${JSON.stringify(findings.map((f) => f.message))}`);
    });
  }

  for (const [title, edit] of EQUIVALENT) {
    test(`${title}: clean`, (t) => {
      assert.deepEqual(findingsOf(t, edited(edit)), []);
    });
  }

  for (const [title, text, expected] of [
    ['release.yml is missing', null, /cannot read the file/],
    ['release.yml is not YAML', '{{{', /release\.yml is not valid YAML/],
    ['release.yml has no jobs', 'name: x\n', /not a workflow with a jobs mapping/],
  ]) {
    test(`${title}: one finding`, (t) => {
      const findings = findingsOf(t, text);
      assert.equal(findings.length, 1, JSON.stringify(findings));
      assert.match(findings[0].message, expected);
    });
  }
});
