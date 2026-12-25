'use strict';

/**
 * #7305: detection cases for the `agents-read-before-write` text contract. The contract runs against a copy of the files
 * it reads, untouched and then with one occurrence of one guarded sentence removed per case, so a file with two write
 * steps is checked at each step. Each case must be a finding on the changed file. The real files are checked once, in
 * scripts/run-static-checks.cjs.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { refusalSentence, wantedByFile } = require('../scripts/static-checks/text-contracts/agents-read-before-write.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const CONTRACT = 'agents-read-before-write.cjs';
const WANTED = [...wantedByFile()];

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

function assertOneFindingOn(findings, rel) {
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, rel);
}

describe('#7305 agents-read-before-write contract', () => {
  test('every covered copy as shipped passes', (t) => {
    assert.deepEqual(findingsOf(copyOfRepoFiles(t)), []);
  });

  for (const [rel, { phrases, refusals }] of WANTED) {
    for (const [phrase, count] of phrases) {
      for (let nth = 0; nth < count; nth += 1) {
        test(`${rel} without "${phrase}" (step ${nth + 1} of ${count}) is a finding`, (t) => {
          assertOneFindingOn(removeOccurrence(t, rel, phrase, nth), rel);
        });
      }
    }
    for (let nth = 0; nth < refusals; nth += 1) {
      test(`${rel} without the refused-Write sentence (step ${nth + 1} of ${refusals}) is a finding`, (t) => {
        assertOneFindingOn(removeOccurrence(t, rel, refusalSentence, nth), rel);
      });
    }
  }
});
