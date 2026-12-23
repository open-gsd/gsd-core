'use strict';

/**
 * #6916: detection cases for the `reviewer-read-before-write` text contract. The contract runs against a copy of the
 * files it reads, untouched and then with one guarded sentence removed per case; each case must be a finding on the
 * changed file. The real files are checked once, in scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'reviewer-read-before-write';
const WORKFLOW = 'gsd-core/workflows/code-review-fix.md';
const { REVIEWER_COPIES: COPIES, REVIEWER_GUARDED: GUARDED } = require('../scripts/reviewer-copies-helpers.cjs');

function copyOfRepoFiles(t) {
  const root = createTempDir('gsd-reviewer-read-before-write-contract-');
  t.after(() => cleanup(root));
  // the contract requires its helper as '../../<name>', so the copy keeps the scripts/ layout
  const dir = path.join(root, 'scripts', 'static-checks', 'text-contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  for (const rel of [...COPIES, WORKFLOW, 'scripts/reviewer-copies-helpers.cjs']) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...rel.split('/')), abs);
  }
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const findingsOf = (tree) => textContracts.run({ ...tree, minContracts: 1 });

describe('#6916 reviewer-read-before-write contract', () => {
  test('the untouched copies pass', (t) => {
    assert.deepEqual(findingsOf(copyOfRepoFiles(t)), []);
  });

  const cases = [...COPIES.flatMap((rel) => GUARDED.map((phrase) => [rel, phrase])), [WORKFLOW, 'Unverified:']];
  for (const [rel, phrase] of cases) {
    test(`${rel} without "${phrase}" is a finding`, (t) => {
      const tree = copyOfRepoFiles(t);
      const abs = path.join(tree.root, ...rel.split('/'));
      const text = fs.readFileSync(abs, 'utf8');
      assert.ok(text.includes(phrase), 'the copy holds the phrase to start with');
      fs.writeFileSync(abs, text.split(phrase).join('removed'));
      const findings = findingsOf(tree);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].file, rel);
    });
  }
});
