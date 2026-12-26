'use strict';

/**
 * #7305: detection cases for the `agents-read-before-write` text contract. The contract runs against a copy of the files
 * it reads, untouched and then with one occurrence of one guarded sentence removed per case, so a file with two write
 * steps is checked at each step. Each case must be a finding on the changed file. The covered agents and files are
 * pinned here, so a deleted table row fails too. The real files are checked once, in scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { table, wantedByFile } = require('../scripts/static-checks/text-contracts/agents-read-before-write.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'agents-read-before-write.cjs';
const WANTED = [...wantedByFile()];

// Each covered agent with the number of its write steps.
const AGENTS = {
  'behavior-verifier': 2,
  'codebase-mapper': 1,
  'doc-classifier': 1,
  'doc-synthesizer': 3,
  'doc-verifier': 1,
  'doc-writer': 3,
  'dom-verifier': 1,
  'eval-auditor': 1,
  executor: 1,
  'intel-updater': 1,
  'phase-researcher': 1,
  'project-researcher': 1,
  'research-synthesizer': 1,
  roadmapper: 3,
  'ui-auditor': 1,
  'ui-researcher': 1,
  verifier: 1,
};

// Each other covered file (a prompt that orders the write) with the number of its write steps.
const PROMPTS = {
  'capabilities/deep-verify/fragments/verify-pre.md': 2,
  'capabilities/live-dom-uat/fragments/execute-wave-post.md': 1,
  'capabilities/research/fragments/plan-pre.md': 1,
  'gsd-core/workflows/docs-update.md': 9,
  'gsd-core/workflows/docs-update/steps/dispatch-monorepo-packages.md': 1,
  'gsd-core/workflows/execute-phase.md': 1,
  'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md': 1,
  // No write step: the line that drops the executor prompt's SUMMARY.md sentences.
  'gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md': 0,
  'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md': 1,
  'gsd-core/workflows/execute-plan.md': 1,
  'gsd-core/workflows/ingest-docs.md': 1,
  'gsd-core/workflows/map-codebase.md': 4,
  'gsd-core/workflows/new-milestone.md': 4,
  'gsd-core/workflows/new-project.md': 3,
  'gsd-core/workflows/new-project/detail/elaboration.md': 4,
  'gsd-core/workflows/quick-batch/steps/research-phase.md': 1,
  'gsd-core/workflows/quick-batch/steps/verification-wave.md': 1,
  'gsd-core/workflows/quick/steps/quick-verification.md': 1,
  'gsd-core/workflows/quick/steps/research-phase.md': 1,
  'gsd-core/workflows/ui-phase.md': 1,
};

const copiesOf = (name) => [`agents/gsd-${name}.md`, `agents/gsd-${name}.compact.md`, `pi/package-agents/gsd-${name}.md`]
  .filter((rel) => fs.existsSync(path.join(REPO_ROOT, ...rel.split('/'))));

function copyOfRepoFiles(t) {
  const root = createTempDir('gsd-agents-read-before-write-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', CONTRACT), path.join(dir, CONTRACT));
  for (const [rel] of WANTED) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...rel.split('/')), abs);
  }
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const findingsOf = (tree) => textContracts.run({ ...tree, minContracts: 1 });

// Removes the nth occurrence (from 0) of `phrase` and leaves every other one in place.
function removeOccurrence(t, rel, phrase, nth) {
  const tree = copyOfRepoFiles(t);
  const abs = path.join(tree.root, ...rel.split('/'));
  const parts = fs.readFileSync(abs, 'utf8').split(phrase);
  assert.ok(parts.length > nth + 1, 'the copy holds the phrase to start with');
  fs.writeFileSync(abs, `${parts.slice(0, nth + 1).join(phrase)}removed${parts.slice(nth + 1).join(phrase)}`);
  return findingsOf(tree);
}

describe('#7305 agents-read-before-write contract', () => {
  test('every covered copy as shipped passes', (t) => {
    assert.deepEqual(findingsOf(copyOfRepoFiles(t)), []);
  });

  test('the table holds every existing copy of every covered agent, and the pinned prompt files, at each write step', () => {
    const wanted = Object.entries(AGENTS).flatMap(([name, steps]) => copiesOf(name).map((rel) => [rel, steps]));
    wanted.push(...Object.entries(PROMPTS));
    const inTable = new Map();
    for (const { file, subjects } of table) inTable.set(file, (inTable.get(file) || 0) + subjects.length);
    assert.deepEqual([...inTable].sort(), wanted.sort());
  });

  test('each place that orders or performs the roadmap write returns ROADMAP CREATED only otherwise', () => {
    const carriers = table.filter((row) => row.also.some((sentence) => sentence.startsWith('Otherwise return'))).map((row) => row.file);
    assert.deepEqual(carriers.sort(), [
      ...copiesOf('roadmapper'),
      'gsd-core/workflows/ingest-docs.md',
      'gsd-core/workflows/new-milestone.md',
      'gsd-core/workflows/new-project.md',
    ].sort());
  });

  for (const [rel, phrases] of WANTED) {
    for (const [phrase, count] of phrases) {
      for (let nth = 0; nth < count; nth += 1) {
        test(`${rel} without "${phrase}" (${nth + 1} of ${count}) is a finding`, (t) => {
          const findings = removeOccurrence(t, rel, phrase, nth);
          assert.equal(findings.length, 1);
          assert.equal(findings[0].file, rel);
        });
      }
    }
  }
});
