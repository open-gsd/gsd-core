'use strict';

// #6912: the commit phase detector kept the empty segment of `.planning/phases//01-x/…`, so no phase
// resolved, the `phase_commit_docs` override was never consulted and the commit went through. Git reads
// the doubled slash as the same file (so do `.` and `..` segments), so every spelling must resolve the same phase.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempGitProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { detectPhaseNumberFromFiles } = require('../gsd-core/bin/lib/commands.cjs');

describe('#6912 detectPhaseNumberFromFiles ignores empty path segments', () => {
  const cases = [
    ['canonical', '.planning/phases/01-x/a.md', '01'],
    ['doubled slash after phases', '.planning/phases//01-x/a.md', '01'],
    ['triple slash after phases', '.planning/phases///01-x/a.md', '01'],
    ['doubled slash before phases', '.planning//phases/01-x/a.md', '01'],
    ['doubled slash after the phase directory', '.planning/phases/01-x//a.md', '01'],
    ['dot-slash prefix with a doubled slash', './.planning/phases//01-x/a.md', '01'],
    ['backslashes with a doubled separator', '.planning\\phases\\\\01-x\\a.md', '01'],
    ['milestone phases with a doubled slash', '.planning/milestones/v1.0-phases//02-y/a.md', '02'],
    ['decimal phase with a doubled slash', '.planning/phases//45.14-x/a.md', '45.14'],
    ['a dot segment after phases', '.planning/phases/./01-x/a.md', '01'],
    ['a dot segment before phases', '.planning/./phases/01-x/a.md', '01'],
    ['a parent segment that returns to phases', '.planning/phases/../phases/01-x/a.md', '01'],
    ['a parent segment that returns to the phase directory', '.planning/phases/01-x/../01-x/a.md', '01'],
  ];
  for (const [label, file, expected] of cases) {
    test(`${label} resolves ${expected}`, () => {
      assert.equal(detectPhaseNumberFromFiles([file]), expected);
    });
  }

  test('controls: a path with no phase directory still resolves no phase', () => {
    assert.equal(detectPhaseNumberFromFiles(['.planning/phases/']), null);
    assert.equal(detectPhaseNumberFromFiles(['.planning/phases//']), null);
    assert.equal(detectPhaseNumberFromFiles(['.planning/ROADMAP.md']), null);
    assert.equal(detectPhaseNumberFromFiles(['.planning/phases//docs/a.md']), null);
    assert.equal(detectPhaseNumberFromFiles(['.planning/phases/./']), null);
    assert.equal(detectPhaseNumberFromFiles(['.planning/phases/01-x/../ROADMAP.md']), null);
    assert.equal(detectPhaseNumberFromFiles([]), null);
    assert.equal(detectPhaseNumberFromFiles(undefined), null);
  });

  test('property: any run of slashes or dot segments at any separator resolves the canonical phase', () => {
    // A separator is one or more slashes, each optionally followed by a `.` segment (`/./`).
    const slashes = fc.tuple(fc.integer({ min: 1, max: 4 }), fc.boolean()).map(([n, dot]) => '/'.repeat(n) + (dot ? './' : ''));
    fc.assert(
      fc.property(slashes, slashes, slashes, slashes, (a, b, c, d) => {
        const file = `.planning${a}phases${b}01-x${c}sub${d}a.md`;
        assert.equal(detectPhaseNumberFromFiles([file]), '01');
      }),
      { seed: 6912, numRuns: 50 },
    );
  });
});

describe('#6912 commit honors phase_commit_docs through a doubled slash', () => {
  let tmpDir;
  const git = (args) => gitOrThrow(args, { cwd: tmpDir, timeoutMs: GIT_TIMEOUT_MS });
  beforeEach(() => {
    tmpDir = createTempGitProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ commit_docs: true, phase_commit_docs: { '01': false } }),
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-x'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '01-x', 'b.md'), '# b\n');
  });
  afterEach(() => cleanup(tmpDir));

  for (const [label, files] of [
    ['canonical spelling', '.planning/phases/01-x/b.md'],
    ['doubled slash', '.planning/phases//01-x/b.md'],
    ['dot segment', '.planning/phases/./01-x/b.md'],
    ['parent segment', '.planning/phases/../phases/01-x/b.md'],
  ]) {
    test(`${label}: the per-phase false override skips the commit`, () => {
      const result = runGsdTools(`commit "docs(test): noop" --files ${files}`, tmpDir);
      assert.ok(result.success, result.error || '');
      const envelope = JSON.parse(result.output);
      assert.equal(envelope.committed, false);
      assert.equal(envelope.skipped, true);
      assert.equal(envelope.reason, 'skipped_commit_docs_phase_false');
      // The persisted result: nothing was staged or committed.
      assert.equal(git(['diff', '--cached', '--name-only']).trim(), '');
      assert.equal(git(['log', '--oneline', '--', '.planning/phases']).trim(), '');
    });
  }
});
