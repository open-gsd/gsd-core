'use strict';

/**
 * scripts/gen-comment-ratchet-baseline.cjs (#7156): only `--write` writes. Each
 * case passes `main` its own baseline path and measure function, so no case
 * lints the repository.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { captureStringWrites } = require('./helpers/stdio-capture.cjs');
const { main, render, countSites } = require('../scripts/gen-comment-ratchet-baseline.cjs');

const COUNTS = { 'a.cjs': { block: 1 }, 'b.cjs': { directive: 2 } };
const SENTINEL = '{ "sentinel.cjs": { "block": 9 } }\n';

/** Run main() against a temporary baseline, capturing both output streams. */
async function run(t, argv, { initial = SENTINEL, measure = async () => COUNTS, target } = {}) {
  const dir = createTempDir('gsd-7156-baseline-');
  t.after(() => cleanup(dir));
  const baselinePath = path.join(dir, 'comment-ratchet.baseline.json');
  fs.writeFileSync(baselinePath, initial);
  let measured = 0;
  const stdout = captureStringWrites(t, process.stdout);
  const stderr = captureStringWrites(t, process.stderr);
  const code = await main(argv, {
    baselinePath: target ? path.join(dir, target) : baselinePath,
    measure: () => { measured += 1; return measure(); },
  });
  return {
    code,
    measured,
    stdout: stdout.join(''),
    stderr: stderr.join(''),
    after: fs.readFileSync(baselinePath, 'utf8'),
  };
}

describe('gen-comment-ratchet-baseline arguments', () => {
  const rejected = [
    ['--help'],
    ['--chek'],
    [],
    ['--check', '--write'],
    ['--write', '--chek'],
  ];
  for (const argv of rejected) {
    test(`[${argv.join(' ')}] exits 2 with usage, without measuring or writing`, async (t) => {
      const r = await run(t, argv);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /^usage: node scripts\/gen-comment-ratchet-baseline\.cjs --write \| --check$/m);
      assert.equal(r.stdout, '');
      assert.equal(r.measured, 0);
      assert.equal(r.after, SENTINEL);
    });
  }

  test('--write writes the measured counts and exits 0', async (t) => {
    const r = await run(t, ['--write']);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'comment-ratchet baseline: wrote 2 files\n');
    assert.equal(r.after, render(COUNTS));
  });

  test('--check exits 0 on an up-to-date baseline and does not write', async (t) => {
    const r = await run(t, ['--check'], { initial: render(COUNTS) });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, 'comment-ratchet baseline: up to date (2 files)\n');
    assert.equal(r.after, render(COUNTS));
  });

  test('--check exits 1 on a stale baseline and does not write', async (t) => {
    const r = await run(t, ['--check']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'comment-ratchet baseline: stale; run node scripts/gen-comment-ratchet-baseline.cjs --write\n');
    assert.equal(r.after, SENTINEL);
  });

  test('a failing measure prints a prefixed error, exits 1 and does not write', async (t) => {
    const r = await run(t, ['--write'], { measure: () => Promise.reject(new Error('lint exploded')) });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^comment-ratchet baseline: Error: lint exploded$/m);
    assert.equal(r.after, SENTINEL);
  });

  test('--write into a missing folder prints a prefixed error and exits 1', async (t) => {
    const r = await run(t, ['--write'], { target: path.join('missing', 'baseline.json') });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^comment-ratchet baseline: Error: ENOENT/m);
    assert.equal(r.stdout, '');
    assert.equal(r.after, SENTINEL);
  });
});

describe('gen-comment-ratchet-baseline countSites', () => {
  const site = { ruleId: 'local/max-comment-block-lines' };
  const linted = { filePath: path.join(__dirname, '..', 'a.cjs'), fatalErrorCount: 0, messages: [site] };
  const unparsed = {
    filePath: path.join(__dirname, '..', 'broken.cjs'),
    fatalErrorCount: 1,
    messages: [{ ruleId: null, fatal: true }],
  };

  test('rejects a result set with a file ESLint could not parse, naming it', () => {
    assert.throws(() => countSites([linted, unparsed]), /ESLint could not parse broken\.cjs/);
  });

  test('counts the same results without the unparsed file', () => {
    assert.deepEqual(countSites([linted]), { 'a.cjs': { block: 1 } });
  });
});
