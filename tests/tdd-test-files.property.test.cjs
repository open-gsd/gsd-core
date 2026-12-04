'use strict';

/**
 * Property-based tests for the #5181 test-file matcher
 *
 * Module: gsd-core/bin/lib/tdd-test-files.cjs (built from src/tdd-test-files.cts), driven through
 * the public `isTestFilePath` with samples from the shared SAMPLES_BY_GLOB.
 *
 * Properties tested:
 *   (a) separator invariance: `/` and `\` spell the same path
 *   (b) depth invariance: every glob instance stays a test file under 0, 1, 2, ... parent directories
 *   (c) paths built only from non-test names are never test files; `test_*.py` is a basename match
 *   (d) git (`log -- TEST_FILE_GIT_PATHSPECS`) and `isTestFilePath` agree on random nested,
 *       mixed-case paths seeded into one repo
 *   (e) empty segments and edge separators change nothing; `''`, `/`, `//` and `\` are not test files
 */

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createTempGitProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/git-fixture.cjs');
const { isTestFilePath, TEST_FILE_GIT_PATHSPECS } = require('../gsd-core/bin/lib/tdd-test-files.cjs');
const { SAMPLES_BY_GLOB } = require('./helpers/tdd-test-paths.cjs');

// A directory segment that is not a test directory name (`test`, `tests`, `__tests__`).
// A name Windows reserves (in any case) cannot be created on disk; no segment may spell one.
const RESERVED = new Set(['con', 'nul', 'aux', 'prn']);
const filler = fc.stringMatching(/^[a-z]{1,8}$/).filter((s) => s !== 'test' && s !== 'tests' && !RESERVED.has(s));
const fillers = fc.array(filler, { maxLength: 4 });
const recase = (s, mode) => (mode === 'upper' ? s.toUpperCase() : mode === 'cap' ? s[0].toUpperCase() + s.slice(1) : s);
const caseMode = fc.constantFrom('lower', 'upper', 'cap');

// Paths seeded into one repo by (d). Directories share one case per run, so a case-folding disk
// (macOS, Windows) never sees one directory spelled two ways; each file name carries its own case,
// and uniqueness is on the lowercased path, so no two files collide there either.
const dirNames = fc.oneof(filler, fc.constantFrom('tests', '__tests__', 'testing', 'mytests'));
const stems = fc.stringMatching(/^[a-z]{1,6}$/).filter((s) => !RESERVED.has(s));
const names = fc.tuple(
  fc.constantFrom('', 'test_'), stems,
  fc.constantFrom('.js', '.py', '.go', '.test.js', '.spec.ts', '_test.go', '_test.py', '_test.exs', '_spec.rb', '_test.rb'),
).map((parts) => parts.join(''));
const seededPaths = fc.tuple(
  caseMode,
  fc.uniqueArray(
    fc.tuple(fc.array(dirNames, { maxLength: 3 }), caseMode, names)
      .map(([dirs, mode, name]) => ({ dirs, name: recase(name, mode) })),
    { minLength: 1, maxLength: 25, selector: ({ dirs, name }) => [...dirs, name].join('/').toLowerCase() },
  ),
).map(([dirMode, entries]) => entries.map(({ dirs, name }) => [...dirs.map((d) => recase(d, dirMode)), name].join('/')));
// Every shared sample of every glob, flattened; the owner is tests/helpers/tdd-test-paths.cjs.
const samples = Object.entries(SAMPLES_BY_GLOB)
  .flatMap(([glob, paths]) => paths.map((sample) => [glob, sample]));

describe('#5181 tdd-test-files matcher properties', () => {
  test('(a) separator invariance (control, router only: git reads `\\` as a file-name character)', () => {
    const segment = fc.oneof(filler, fc.constantFrom('tests', '__tests__', 'test_a.py', 'a.test.js', 'x.js'));
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), (segments) => {
      assert.equal(isTestFilePath(segments.join('/')), isTestFilePath(segments.join('\\')));
    }));
  });

  test('(b) depth invariance (control): every glob instance is a test file at any depth', () => {
    fc.assert(fc.property(fc.constantFrom(...samples), fillers, ([glob, sample], parents) => {
      const p = [...parents, sample].join('/');
      assert.equal(isTestFilePath(p), true, `${p} (from ${glob}) must be a test file`);
    }));
  });

  test('(c) non-test names and test_-prefixed directories are not test files (control)', () => {
    fc.assert(fc.property(fillers, filler, (parents, name) => {
      const p = [...parents, `${name}.js`].join('/');
      assert.equal(isTestFilePath(p), false, `${p} must not be a test file`);
    }));
    // `test_*.py` is a basename match for the router: a `test_`-prefixed directory is not a test.
    fc.assert(fc.property(fillers, filler, filler, (parents, dir, name) => {
      const p = [...parents, `test_${dir}`, `${name}.py`].join('/');
      assert.equal(isTestFilePath(p), false, `${p} must not be a test file`);
    }));
  });

  describe('(d) git and isTestFilePath agree on random nested, mixed-case paths', () => {
    // The #5181 defect: git read the list differently from the router. One repo, built once; each run replaces the tree and commits it.
    let dir;
    before(() => { dir = createTempGitProject('gsd-5181-agree-'); });
    after(() => cleanup(dir));

    test('every seeded path is a hit exactly when the router says it is a test file', () => {
      fc.assert(fc.property(seededPaths, (files) => {
        for (const entry of fs.readdirSync(dir)) if (entry !== '.git') fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
        for (const rel of files) {
          const abs = path.join(dir, rel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, 'x\n');
        }
        gitOrThrow(['add', '-A'], { cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
        gitOrThrow(['commit', '-m', 'test(1-01): seed', '--allow-empty'], { cwd: dir, timeoutMs: GIT_FIXTURE_TIMEOUT_MS });
        const out = gitOrThrow(['log', '-1', '--format=', '--name-only', '--', ...TEST_FILE_GIT_PATHSPECS], { cwd: dir });
        const hits = new Set(out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
        for (const rel of files) assert.equal(hits.has(rel), isTestFilePath(rel), `${rel}: git ${hits.has(rel)} vs router`);
      }), { numRuns: 25 });
    });
  });

  test('(e) empty segments and edge separators do not change the answer (control)', () => {
    for (const empty of ['', '/', '//', '\\']) assert.equal(isTestFilePath(empty), false, `${JSON.stringify(empty)} is no test file`);
    const segment = fc.oneof(filler, fc.constantFrom('tests', '__tests__', 'test_a.py', 'a.test.js', 'x.js'));
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), (segments) => {
      const messy = `/${segments.join('//')}/`;
      assert.equal(isTestFilePath(messy), isTestFilePath(segments.join('/')), `${messy} must match its clean form`);
      assert.equal(isTestFilePath(messy.replaceAll('/', '\\')), isTestFilePath(segments.join('/')));
    }));
  });
});
