'use strict';

// #6911 — a test or script must not read a `.changeset/<name>.md` fragment by name:
// a release deletes every fragment, and the back-merge carries the deletion.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findViolations, scan } = require('../scripts/lint-changeset-fragment-pin.cjs');

// Fixture lines are assembled so this file never holds a repository-rooted fragment path itself.
const ROOT_TOKEN = 'REPO_ROOT';
const DIR = '.changeset';
const joinForm = (root, frag) => `const x = fs.readFileSync(path.join(${root}, '${DIR}', '${frag}'), 'utf8');`;
const slashForm = (root, frag) => `const x = fs.readFileSync(${root} + '/${DIR}/${frag}', 'utf8');`;

describe('#6911 lint-changeset-fragment-pin', () => {
  test('flags a repository-rooted named fragment, in both the join and the slash form', () => {
    assert.deepEqual(findViolations(joinForm(ROOT_TOKEN, 'lively-sloths-forage.md')), [{ line: 1, fragment: 'lively-sloths-forage.md' }]);
    assert.deepEqual(findViolations(slashForm('__dirname', 'quiet-owls.md')), [{ line: 1, fragment: 'quiet-owls.md' }]);
  });

  test('reports the line number of each pin', () => {
    const src = ['const a = 1;', joinForm('ROOT', 'one.md'), 'const b = 2;', joinForm('repoRoot', 'two.md')].join('\n');
    assert.deepEqual(findViolations(src).map((v) => v.line), [2, 4]);
  });

  test('passes a fixture written into the test\'s own temp directory (not repository-rooted)', () => {
    assert.deepEqual(findViolations(joinForm('dir', 'fix-one.md')), []);
    assert.deepEqual(findViolations(joinForm('tmp', 'bad-fragment.md')), []);
  });

  test('passes the permanent README and a directory enumeration', () => {
    assert.deepEqual(findViolations(joinForm(ROOT_TOKEN, 'README.md')), []);
    assert.deepEqual(findViolations(`const files = fs.readdirSync(path.join(${ROOT_TOKEN}, '${DIR}'));`), []);
  });

  test('honours an allow-changeset-pin comment on the same or the previous line, only with a reason', () => {
    const line = joinForm(ROOT_TOKEN, 'kept.md');
    assert.deepEqual(findViolations(`${line} // allow-changeset-pin: fixture that is committed forever`), []);
    assert.deepEqual(findViolations(`// allow-changeset-pin: fixture that is committed forever\n${line}`), []);
    assert.equal(findViolations(`${line} // allow-changeset-pin:`).length, 1, 'a bare marker with no reason does not exempt');
  });

  test('scan() walks tests/ and scripts/ of a tree and names the file', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-cfp-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'tests'));
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'tests', 'bad.test.cjs'), `${joinForm(ROOT_TOKEN, 'gone.md')}\n`);
    fs.writeFileSync(path.join(root, 'scripts', 'ok.cjs'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(root, 'notes', 'ignored.cjs'), `${joinForm(ROOT_TOKEN, 'outside-scan.md')}\n`);
    assert.deepEqual(scan(root), [{ file: 'tests/bad.test.cjs', line: 1, fragment: 'gone.md' }]);
  });

  test('the live repository carries no pin', () => {
    assert.deepEqual(scan(path.join(__dirname, '..')), []);
  });
});
