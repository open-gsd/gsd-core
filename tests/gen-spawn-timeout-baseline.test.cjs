'use strict';

/**
 * scripts/gen-spawn-timeout-baseline.cjs (#7148): `--write` regenerates the
 * baseline of `local/spawn-timeout-below-backstop`, `--check` lists every entry
 * above its file's count and every entry for a missing file. Both run against a
 * fixture tree through `--root` and `--baseline`, as a real child process.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, assertSeamExit } = require('./helpers/process-seam.cjs');

const GENERATOR = path.join(__dirname, '..', 'scripts', 'gen-spawn-timeout-baseline.cjs');

// Fixture code: a spawn site is a binding from a known module, so each file requires the seam.
const SEAM_REQUIRE = "const { runNode } = require('./helpers/process-seam.cjs');\n";
const TWO_SITES = `'use strict';\n${SEAM_REQUIRE}runNode(p, { timeout: 5000 });\nrunNode(p, { timeoutMs: 6000 });\n`;
const ONE_SITE = `'use strict';\n${SEAM_REQUIRE}runNode(p, { timeoutMs: 7000 });\n`;
const NO_SITE = `'use strict';\n${SEAM_REQUIRE}runNode(p, { input });\n`;

/** A fixture repo: tests/{b,a,clean}.test.cjs and an empty eslint-rules/ directory. */
function makeFixture(t) {
  const root = createTempDir('gsd-7148-baseline-');
  t.after(() => cleanup(root));
  fs.mkdirSync(path.join(root, 'tests', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(root, 'eslint-rules'));
  fs.writeFileSync(path.join(root, 'tests', 'b.test.cjs'), ONE_SITE);
  fs.writeFileSync(path.join(root, 'tests', 'a.test.cjs'), TWO_SITES);
  fs.writeFileSync(path.join(root, 'tests', 'clean.test.cjs'), NO_SITE);
  // One directory down: the seam require resolves against the file's own path.
  fs.writeFileSync(path.join(root, 'tests', 'sub', 'c.test.cjs'), ONE_SITE.replace('./helpers/', '../helpers/'));
  const baselinePath = path.join(root, 'eslint-rules', 'spawn-timeout-below-backstop.baseline.json');
  return { root, baselinePath };
}

function generate(mode, { root, baselinePath }) {
  return runNode([GENERATOR, mode, '--root', root, '--baseline', baselinePath]);
}

function writeBaseline(fx, entries) {
  fs.writeFileSync(fx.baselinePath, `${JSON.stringify(entries, null, 2)}\n`);
}

describe('gen-spawn-timeout-baseline --write', () => {
  test('writes sorted keys with the rule\'s counts and omits files with no sites', (t) => {
    const fx = makeFixture(t);
    const r = generate('--write', fx);
    assertSeamExit(assert, r, 0);
    const written = JSON.parse(fs.readFileSync(fx.baselinePath, 'utf8'));
    assert.deepEqual(written, { 'tests/a.test.cjs': 2, 'tests/b.test.cjs': 1, 'tests/sub/c.test.cjs': 1 });
    assert.deepEqual(Object.keys(written), ['tests/a.test.cjs', 'tests/b.test.cjs', 'tests/sub/c.test.cjs']);
  });

  test('lowers an entry above the count, and drops an entry whose file is missing or has no sites left', (t) => {
    const fx = makeFixture(t);
    writeBaseline(fx, {
      'tests/a.test.cjs': 9,
      'tests/clean.test.cjs': 3,
      'tests/gone.test.cjs': 4,
    });
    assertSeamExit(assert, generate('--write', fx), 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(fx.baselinePath, 'utf8')), {
      'tests/a.test.cjs': 2,
      'tests/b.test.cjs': 1,
      'tests/sub/c.test.cjs': 1,
    });
  });
});

describe('gen-spawn-timeout-baseline --check', () => {
  test('exits 0 when no entry is above its file\'s count', (t) => {
    const fx = makeFixture(t);
    assertSeamExit(assert, generate('--write', fx), 0);
    assertSeamExit(assert, generate('--check', fx), 0);
  });

  test('an entry below its file\'s count is the rule\'s to report, not the check\'s', (t) => {
    const fx = makeFixture(t);
    writeBaseline(fx, { 'tests/a.test.cjs': 1 });
    assertSeamExit(assert, generate('--check', fx), 0);
  });

  test('exits 1 and lists every entry above its count and every entry for a missing file', (t) => {
    const fx = makeFixture(t);
    writeBaseline(fx, {
      'tests/a.test.cjs': 5,
      'tests/b.test.cjs': 1,
      'tests/clean.test.cjs': 2,
      'tests/gone.test.cjs': 1,
    });
    const r = generate('--check', fx);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.ok(r.stderr.includes('tests/a.test.cjs: baseline 5 is above the current count 2'), r.stderr);
    assert.ok(r.stderr.includes('tests/clean.test.cjs: baseline 2 is above the current count 0'), r.stderr);
    assert.ok(r.stderr.includes('tests/gone.test.cjs: file is missing'), r.stderr);
    assert.equal(r.stderr.includes('tests/b.test.cjs'), false, 'an entry at its count is not listed');
  });

  test('--check writes nothing', (t) => {
    const fx = makeFixture(t);
    writeBaseline(fx, { 'tests/a.test.cjs': 5 });
    const before = fs.readFileSync(fx.baselinePath, 'utf8');
    assert.equal(generate('--check', fx).exitCode, 1);
    assert.equal(fs.readFileSync(fx.baselinePath, 'utf8'), before);
  });

  test('a missing baseline file is an empty baseline', (t) => {
    const fx = makeFixture(t);
    assertSeamExit(assert, generate('--check', fx), 0);
  });
});

describe('gen-spawn-timeout-baseline: no mode', () => {
  test('exits 2 with usage and touches no file', (t) => {
    const fx = makeFixture(t);
    const r = runNode([GENERATOR, '--root', fx.root, '--baseline', fx.baselinePath]);
    assert.equal(r.exitCode, 2, r.stderr);
    assert.equal(fs.existsSync(fx.baselinePath), false);
  });
});

describe('gen-spawn-timeout-baseline: arguments and failures', () => {
  test('--check together with --write is a usage error and writes nothing', (t) => {
    const fx = makeFixture(t);
    const r = runNode([GENERATOR, '--check', '--write', '--root', fx.root, '--baseline', fx.baselinePath]);
    assert.equal(r.exitCode, 2, r.stderr);
    assert.ok(r.stderr.includes('mutually exclusive'), r.stderr);
    assert.equal(fs.existsSync(fx.baselinePath), false);
  });

  test('an option whose value is the next flag is a usage error and writes nothing', (t) => {
    const fx = makeFixture(t);
    const r = runNode([GENERATOR, '--root', '--write', '--baseline', fx.baselinePath]);
    assert.equal(r.exitCode, 2, r.stderr);
    assert.equal(fs.existsSync(fx.baselinePath), false);
  });

  test('an option with no value at the end of argv is a usage error', (t) => {
    const fx = makeFixture(t);
    const r = runNode([GENERATOR, '--write', '--root', fx.root, '--baseline']);
    assert.equal(r.exitCode, 2, r.stderr);
    assert.equal(fs.existsSync(fx.baselinePath), false);
  });

  test('an error inside main is printed and exits non-zero, not swallowed as an unhandled rejection', (t) => {
    const fx = makeFixture(t);
    fs.writeFileSync(fx.baselinePath, '{ not json');
    const r = runNode([GENERATOR, '--check', '--root', fx.root, '--baseline', fx.baselinePath]);
    assert.equal(r.exitCode, 1, r.stderr);
    assert.ok(r.stderr.startsWith('spawn-timeout baseline: '), r.stderr);
  });
});
