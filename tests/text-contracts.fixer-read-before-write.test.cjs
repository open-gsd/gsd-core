'use strict';

/**
 * #7304: detection cases for the `fixer-read-before-write` text contract. The contract runs against a copy of the files
 * it reads, untouched and then with one guarded sentence removed per case; each case must be a finding on the changed
 * file. The real files are checked once, in scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { copies, guarded } = require('../scripts/static-checks/text-contracts/fixer-read-before-write.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'fixer-read-before-write.cjs';

function copyOfRepoFiles(t) {
  const root = createTempDir('gsd-fixer-read-before-write-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'static-checks', 'text-contracts', CONTRACT), path.join(dir, CONTRACT));
  for (const rel of copies) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ...rel.split('/')), abs);
  }
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const findingsOf = (tree) => textContracts.run({ ...tree, minContracts: 1 });

describe('#7304 fixer-read-before-write contract', () => {
  test('the untouched copies pass', (t) => {
    assert.deepEqual(findingsOf(copyOfRepoFiles(t)), []);
  });

  for (const [rel, phrase] of copies.flatMap((c) => guarded.map((g) => [c, g]))) {
    test(`${rel} without "${phrase}" is a finding`, (t) => {
      const tree = copyOfRepoFiles(t);
      const abs = path.join(tree.root, ...rel.split('/'));
      const parts = fs.readFileSync(abs, 'utf8').split(phrase);
      assert.ok(parts.length > 1, 'the copy holds the phrase to start with');
      fs.writeFileSync(abs, parts.join('removed'));
      const findings = findingsOf(tree);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].file, rel);
    });
  }
});
