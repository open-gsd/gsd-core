'use strict';

/**
 * fold-helper-shadowing.test.cjs
 *
 * Detection cases for scripts/static-checks/fold-helper-shadowing.cjs (#4409).
 * The scan of the real tests/ tree is no longer a test: it runs once in
 * scripts/run-static-checks.cjs (ADR-6315 item 19, #6434). These cases run the
 * check on small temporary trees, so each fails when the check stops detecting
 * what it exists to detect.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const check = require('../scripts/static-checks/fold-helper-shadowing.cjs');

/** A repository root whose tests/ holds the given files. */
function makeRoot(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-fold-shadow-'));
  t.after(() => cleanup(root));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(root, 'tests', ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return root;
}

const run = (root, extra = {}) => check.run({ root, known: [], minFiles: 0, ...extra });

const shadowed = (name) => `function ${name}() { return 1; }\n{\n  function ${name}() { return 2; }\n}\n`;

describe('foldShadowedIn', () => {
  test('a function re-declared inside a program-level block is a shadow, at both lines', (t) => {
    const root = makeRoot(t, { 'a.test.cjs': shadowed('helper') });
    const shadows = check.foldShadowedIn(path.join(root, 'tests'), 'a.test.cjs');
    assert.equal(shadows.length, 1);
    assert.equal(shadows[0].key, 'a.test.cjs::helper');
    assert.equal(shadows[0].moduleLine, 1);
    assert.equal(shadows[0].foldLine, 3);
  });

  test('an arrow-form helper shadows the same way', (t) => {
    const root = makeRoot(t, { 'a.test.cjs': 'const helper = () => 1;\n{\n  const helper = () => 2;\n}\n' });
    assert.equal(check.foldShadowedIn(path.join(root, 'tests'), 'a.test.cjs').length, 1);
  });

  test('a helper re-declared deep inside the fold (in the callback of a describe) is a shadow', (t) => {
    const root = makeRoot(t, {
      'a.test.cjs': "function helper() {}\n{\n  describe('x', () => {\n    function helper() {}\n  });\n}\n",
    });
    const shadows = check.foldShadowedIn(path.join(root, 'tests'), 'a.test.cjs');
    assert.equal(shadows.length, 1);
    assert.equal(shadows[0].foldLine, 4);
  });

  test('a helper declared once, a different name inside the fold, and a nested non-fold function are not shadows', (t) => {
    const root = makeRoot(t, {
      'a.test.cjs': 'function helper() {}\n{\n  function other() {}\n}\n',
      'b.test.cjs': 'function helper() {}\nfunction outer() {\n  function helper() {}\n}\n',
    });
    const dir = path.join(root, 'tests');
    assert.deepEqual(check.foldShadowedIn(dir, 'a.test.cjs'), []);
    assert.deepEqual(check.foldShadowedIn(dir, 'b.test.cjs'), []);
  });
});

describe('run: the findings', () => {
  test('a clean tree and an empty baseline report nothing', (t) => {
    assert.deepEqual(run(makeRoot(t, { 'a.test.cjs': 'const x = 1;\n' })), []);
  });

  test('the default minimum is 901 files (the old test required more than 900)', () => {
    assert.equal(check.MIN_FILES, 901);
  });

  test('a new shadow is reported and names the file and helper', (t) => {
    const findings = run(makeRoot(t, { 'other.test.cjs': shadowed('helper') }));
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, 'tests/other.test.cjs');
    assert.match(findings[0].message, /other\.test\.cjs::helper is a new fold-shadowed helper/);
  });

  test('a baseline entry that is no longer shadowed is a finding (the baseline only shrinks)', (t) => {
    const findings = run(makeRoot(t, { 'a.test.cjs': 'const x = 1;\n' }), { known: ['gone.test.cjs::helper'] });
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /gone\.test\.cjs::helper is in KNOWN_FOLD_SHADOWS but no longer shadowed/);
  });

  test('a baselined shadow is accepted, and a duplicate pair needs both entries', (t) => {
    const root = makeRoot(t, { 'other.test.cjs': shadowed('helper') });
    assert.deepEqual(run(root, { known: ['other.test.cjs::helper'] }), []);
    const twice = makeRoot(t, {
      'other.test.cjs': 'function helper() {}\n{\n  function helper() {}\n  function helper() {}\n}\n',
    });
    assert.equal(run(twice, { known: ['other.test.cjs::helper'] }).length, 1);
    assert.deepEqual(run(twice, { known: ['other.test.cjs::helper', 'other.test.cjs::helper'] }), []);
  });

  test('a corpus smaller than the minimum is a finding: exactly the minimum passes, one more required fails', (t) => {
    const root = makeRoot(t, { 'a.test.cjs': 'const x = 1;\n', 'b.test.cjs': 'const y = 1;\n' });
    assert.deepEqual(run(root, { minFiles: 2 }), []);
    const findings = run(root, { minFiles: 3 });
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /expected the full corpus \(at least 3 files\), scanned 2/);
  });

  test('a file that does not parse is a finding, not a skip', (t) => {
    const findings = run(makeRoot(t, { 'broken.test.cjs': 'const = ;\n' }));
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /the corpus scan failed/);
  });
});
