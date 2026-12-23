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
const { main, render } = require('../scripts/gen-comment-ratchet-baseline.cjs');

const COUNTS = { 'a.cjs': { block: 1 }, 'b.cjs': { directive: 2 } };
const SENTINEL = '{ "sentinel.cjs": { "block": 9 } }\n';

/** Run main() against a temporary baseline, capturing both output streams. */
async function run(t, argv, { initial = SENTINEL, measure = async () => COUNTS } = {}) {
  const dir = createTempDir('gsd-7156-baseline-');
  t.after(() => cleanup(dir));
  const baselinePath = path.join(dir, 'comment-ratchet.baseline.json');
  fs.writeFileSync(baselinePath, initial);
  let measured = 0;
  const output = { stdout: '', stderr: '' };
  const mocks = ['stdout', 'stderr'].map((name) => t.mock.method(process[name], 'write', (chunk) => {
    output[name] += chunk;
    return true;
  }));
  let code;
  try {
    code = await main(argv, { baselinePath, measure: () => { measured += 1; return measure(); } });
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  return { code, measured, ...output, after: fs.readFileSync(baselinePath, 'utf8') };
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
});
