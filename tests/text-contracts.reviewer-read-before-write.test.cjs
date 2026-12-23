'use strict';

/**
 * #6916: detection cases for the `reviewer-read-before-write` text contract. The contract runs against a copy of the
 * three reviewer files it reads, untouched and then with one guarded sentence removed per copy; each case must be a
 * finding that names the contract. The real files are checked once, in scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'reviewer-read-before-write';
const { REVIEWER_COPIES: COPIES } = require('../scripts/reviewer-copies-helpers.cjs');
const GUARDED = ['Read it first, then Write over it', 'return its error as your result'];

function copyOfRepoFiles(t) {
  const root = createTempDir('gsd-reviewer-read-before-write-contract-');
  t.after(() => cleanup(root));
  // the contract requires its helper as '../../<name>', so the copy keeps the scripts/ layout
  const dir = path.join(root, 'scripts', 'static-checks', 'text-contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  for (const rel of [...COPIES, 'scripts/reviewer-copies-helpers.cjs']) {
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

  for (const rel of COPIES) {
    for (const phrase of GUARDED) {
      test(`${rel} without "${phrase}" is a finding`, (t) => {
        const tree = copyOfRepoFiles(t);
        const abs = path.join(tree.root, ...rel.split('/'));
        const text = fs.readFileSync(abs, 'utf8');
        assert.ok(text.includes(phrase), 'the copy holds the phrase to start with');
        fs.writeFileSync(abs, text.split(phrase).join('removed'));
        const findings = findingsOf(tree);
        assert.equal(findings.length, 1);
        assert.match(findings[0].message, new RegExp(`^${CONTRACT}:.*${rel.replace(/[.]/g, '\\.')}`));
      });
    }
  }
});
