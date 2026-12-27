/**
 * tests/uat-complete-session.test.cjs — #5105 test matrix rows T1-T4, and the
 * uat.record-result (#6390) suite after them.
 *
 * FAILING-FIRST: `uat.complete-session` (CLI verb) and `completeUatSession`
 * (pure core, src/uat.cts / compiled gsd-core/bin/lib/uat.cjs) do not exist
 * yet — design 40-design.md §R "R1". These tests encode the required
 * contract; they are expected to fail until R1 lands, then pass unchanged.
 *
 * Design: .gsd/phase/fix-5105-verify-lifecycle-writes/40-design.md §R.
 * Matrix: .gsd/phase/fix-5105-verify-lifecycle-writes/50-test-matrix.md T1-T4.
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { runGit, requireExited } = require('./helpers/process-seam.cjs');
const { makeFakeClock } = require('./helpers/clock.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

// Lazy — this module does not export completeUatSession yet (fail-first).
// Requiring it up front (rather than inside each test) would crash the whole
// file before a single test() registers if the compiled lib itself failed to
// load for an unrelated reason; requiring the FUNCTION lazily per-test keeps
// each row's failure isolated and diagnosable.
function loadCompleteUatSession() {
  const lib = require('../gsd-core/bin/lib/uat.cjs');
  return lib.completeUatSession;
}

function gitHeadCount(cwd) {
  const { execFileSync } = require('child_process');
  return execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS }).trim();
}

// A UAT that is already fully complete: status complete, Current Test
// cleared, every row resolved (pass).
function completeUatContent({ updated = '2026-01-01T00:00:00Z' } = {}) {
  return [
    '---',
    'status: complete',
    'phase: 01-foo',
    'started: 2026-01-01T00:00:00Z',
    `updated: ${updated}`,
    '---',
    '',
    '## Current Test',
    '',
    '[testing complete]',
    '',
    '## Tests',
    '',
    '### 1. Login Form',
    'expected: Form displays with email and password fields',
    'result: pass',
    '',
    '### 2. Submit Button',
    'expected: Submitting shows loading state',
    'result: pass',
    '',
  ].join('\n');
}

// A UAT with every row passed, but status still `testing` and a Current Test
// section still naming a pending test (T2).
function testingCompleteUatContent() {
  return [
    '---',
    'status: testing',
    'phase: 01-foo',
    'started: 2026-01-01T00:00:00Z',
    'updated: 2026-01-01T00:00:00Z',
    '---',
    '',
    '## Current Test',
    '',
    '### 2. Submit Button',
    'expected: Submitting shows loading state',
    '',
    '## Tests',
    '',
    '### 1. Login Form',
    'expected: Form displays with email and password fields',
    'result: pass',
    '',
    '### 2. Submit Button',
    'expected: Submitting shows loading state',
    'result: pass',
    '',
  ].join('\n');
}

describe('T1: uat.complete-session on an already-complete UAT — no writes, no commit (#4981 UAT)', () => {
  test('CLI: changed:false; bytes identical; HEAD unchanged', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const before = completeUatContent();
    fs.writeFileSync(uatPath, before);
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false);
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), before, 'bytes must be untouched');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'no new commit on a no-op session');
  });
});

describe('T2: uat.complete-session with every row passed but status testing and a pending Current Test', () => {
  test('CLI: changed:true; status complete; Current Test cleared; one commit', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    fs.writeFileSync(uatPath, testingCompleteUatContent());
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, true);
    const after = fs.readFileSync(uatPath, 'utf-8');
    assert.match(after, /status: complete/);
    assert.match(after, /\[testing complete\]/);
    const headAfter = gitHeadCount(projectDir);
    assert.strictEqual(Number(headAfter) - Number(headBefore), 1, 'exactly one new commit');
  });
});

describe('T3: boundary — candidate differs from baseline only in `updated:` value', () => {
  test('pure core: changed:false, no restore, content is the untouched live bytes', () => {
    const completeUatSession = loadCompleteUatSession();
    assert.strictEqual(typeof completeUatSession, 'function', 'completeUatSession must be exported by uat.cjs (R1)');
    const live = completeUatContent({ updated: '2020-01-01T00:00:00Z' });
    const baseline = completeUatContent({ updated: '2019-06-06T00:00:00Z' });
    const mockClock = () => new Date('2026-05-05T00:00:00Z');
    const result = completeUatSession(live, { clock: mockClock, baseline });
    assert.strictEqual(result.changed, false, 'an updated-only diff against baseline is not material');
    assert.strictEqual(result.restored, undefined, 'an updated-only diff must never trigger a restore write (the #5105 R1 decision)');
    assert.strictEqual(result.content, live, 'content must be the untouched live bytes, never re-rendered');
  });
});

describe('#5105 M1/m1: restore is restricted to a live-vs-candidate diff beyond `updated:`, and is byte-exact to baseline', () => {
  test('(i) pure core: baseline complete, live is the "testing" variant of the same rows → restored:true, content === baseline bytes', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = completeUatContent();
    const live = testingCompleteUatContent();
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z'), baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true, 'live differs from the normalized candidate in status/Current Test, not just updated');
    assert.strictEqual(result.content, baseline, 'restored content must be byte-identical to the committed baseline');
  });

  test('(ii) pure core: live differs from baseline/candidate ONLY in `updated:` → no restore, content untouched (already covered by T3, asserted again here for the M1 grouping)', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = completeUatContent({ updated: '2019-06-06T00:00:00Z' });
    const live = completeUatContent({ updated: '2020-01-01T00:00:00Z' });
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z'), baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, undefined);
    assert.strictEqual(result.content, live);
  });

  test('(iii) pure core: baseline `updated:X` with no space is restored byte-exact (not re-rendered as `updated: X`)', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = completeUatContent().replace('updated: 2026-01-01T00:00:00Z', 'updated:2026-01-01T00:00:00Z');
    const live = testingCompleteUatContent();
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z'), baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true);
    assert.strictEqual(result.content, baseline, 'restored content must preserve baseline\'s exact `updated:` spacing byte-for-byte');
    assert.match(result.content, /^updated:2026-01-01T00:00:00Z$/m, 'no space must be introduced after the colon');
  });

  test('CLI (i): restored case — file bytes equal `git show HEAD:<path>`, tree clean, HEAD unchanged, output restored:true', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const { execFileSync } = require('child_process');
    fs.writeFileSync(uatPath, completeUatContent());
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed complete UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    // Re-open the session on disk without committing: status flips back to
    // testing with a pending Current Test, but every row is still resolved —
    // completeUatSession will normalize this back to the committed baseline.
    fs.writeFileSync(uatPath, testingCompleteUatContent());

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false);
    assert.strictEqual(parsed.restored, true);

    const headBlob = execFileSync('git', ['show', `HEAD:.planning/phases/01-foo/01-UAT.md`], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), headBlob, 'restored file bytes must equal the HEAD blob exactly');
    const statusOut = execFileSync('git', ['status', '--porcelain', '.'], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.strictEqual(statusOut.trim(), '', 'a byte-exact restore must leave the tree clean');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'a restore is not a commit');
  });

  test('CLI (ii): updated-only diff against baseline — file bytes unchanged, no commit', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const before = completeUatContent({ updated: '2020-01-01T00:00:00Z' });
    fs.writeFileSync(uatPath, before);
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT with an updated timestamp'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    // Live differs from the committed baseline ONLY in `updated:`.
    fs.writeFileSync(uatPath, completeUatContent({ updated: '2021-02-02T00:00:00Z' }));
    const liveBytesBefore = fs.readFileSync(uatPath, 'utf-8');

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false);
    assert.strictEqual(parsed.restored, undefined, 'must never restore/write on an updated-only diff');
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), liveBytesBefore, 'file bytes must be unchanged');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'no commit on an updated-only diff');
  });
});

// Found while implementing #5105 (review security finding 1): the baseline's `updated:` line
// is committed file content, so the restore must splice it as literal text — a
// String.prototype.replace replacement string would expand `$'`, `` $` ``, `$&`, `$$` (and
// `$1` when a group exists), writing an early `---` fence or duplicated keys. The restore now
// writes the baseline bytes themselves (no splice, so no replacement pattern is evaluated); the
// `$` cases stay as regression locks, and the restore target is the baseline wherever its
// `updated:` line sits.
describe('#5105: the restore splices the baseline `updated:` line literally and verifies it', () => {
  const clock = () => new Date('2026-05-05T00:00:00Z');

  for (const value of ["$'", '$`', '$&', '$1', '$$', "x$'y$`z$&"]) {
    test(`baseline \`updated: ${value}\` → restored byte-exact to the baseline`, () => {
      const completeUatSession = loadCompleteUatSession();
      const baseline = completeUatContent({ updated: value });
      const live = testingCompleteUatContent();
      const result = completeUatSession(live, { clock, baseline });
      assert.strictEqual(result.changed, false);
      assert.strictEqual(result.restored, true);
      assert.strictEqual(result.content, baseline, 'the restored bytes must be the baseline bytes, not a `$`-pattern expansion');
    });
  }

  test('baseline `updated:` mid-block, live lacks it → restored byte-exact to the baseline', () => {
    const completeUatSession = loadCompleteUatSession();
    const midBlock = (s) => s.replace('status: complete\nphase: 01-foo\n', 'status: complete\nupdated: 2026-01-01T00:00:00Z\nphase: 01-foo\n');
    const baseline = midBlock(completeUatContent().replace(/^updated: .*\n/m, ''));
    const live = testingCompleteUatContent().replace(/^updated: .*\n/m, '');
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true);
    assert.strictEqual(result.content, baseline, 'the restore target is the baseline bytes, wherever its `updated:` line sits');
  });

  test('CLI: baseline `updated:` mid-block, live lacks it → restored to HEAD, nothing committed, tree clean', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const { execFileSync } = require('child_process');
    const seeded = completeUatContent().replace(/^updated: .*\n/m, '').replace('status: complete\nphase: 01-foo\n', 'status: complete\nupdated: 2026-01-01T00:00:00Z\nphase: 01-foo\n');
    fs.writeFileSync(uatPath, seeded);
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT with updated mid-block'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);
    fs.writeFileSync(uatPath, testingCompleteUatContent().replace(/^updated: .*\n/m, ''));

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false);
    assert.strictEqual(parsed.restored, true);
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), seeded, 'restored bytes equal the HEAD bytes');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'nothing committed');
    const statusOut = execFileSync('git', ['status', '--porcelain', '.'], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.strictEqual(statusOut.trim(), '', 'the restore leaves the tree clean');
  });
});

// Found while implementing #5105 (review m7): presence of the `updated:` line is not
// material either — a side LACKING the line differs "only in updated" from a side
// carrying any value, in both directions, and a restore re-creates or removes the line
// byte-exactly to match the baseline.
describe('#5105 m7: a missing `updated:` line is equivalent to any `updated:` value', () => {
  const clock = () => new Date('2026-05-05T00:00:00Z');
  const withoutUpdated = (s) => s.replace(/^updated: .*\n/m, '');

  test('baseline lacks `updated:`, live carries one → changed:false, no restore, live untouched', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = withoutUpdated(completeUatContent());
    const live = completeUatContent({ updated: '2021-02-02T00:00:00Z' });
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, undefined);
    assert.strictEqual(result.content, live);
  });

  test('baseline carries `updated:`, live lacks it → changed:false, no restore, live untouched', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = completeUatContent();
    const live = withoutUpdated(completeUatContent());
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, undefined);
    assert.strictEqual(result.content, live);
  });

  test('re-opened live with `updated:`, baseline without → restored byte-exact (line removed)', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = withoutUpdated(completeUatContent());
    const live = testingCompleteUatContent();
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true);
    assert.strictEqual(result.content, baseline);
  });

  test('re-opened live without `updated:`, baseline with one → restored byte-exact (line re-created)', () => {
    const completeUatSession = loadCompleteUatSession();
    // completeUatContent's `updated:` is the LAST frontmatter key, so the re-created line
    // (appended before the closing fence) lands exactly where the baseline has it.
    const baseline = completeUatContent();
    const live = withoutUpdated(testingCompleteUatContent());
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true);
    assert.strictEqual(result.content, baseline);
  });
});

// Found while implementing #5105 (review M4): a CRLF document behaves exactly like its
// LF counterpart — no spurious material change from a re-emitted bare-LF line.
describe('#5105 M4: CRLF documents behave exactly as LF', () => {
  const crlf = (s) => s.replace(/\n/g, '\r\n');
  const clock = () => new Date('2026-05-05T00:00:00Z');

  test('live byte-identical to a CRLF baseline → changed:false, content untouched', () => {
    const completeUatSession = loadCompleteUatSession();
    const doc = crlf(completeUatContent());
    const result = completeUatSession(doc, { clock, baseline: doc });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, undefined);
    assert.strictEqual(result.content, doc);
  });

  test('CRLF live differing only in `updated:` → changed:false, no restore, content untouched', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = crlf(completeUatContent({ updated: '2019-06-06T00:00:00Z' }));
    const live = crlf(completeUatContent({ updated: '2020-01-01T00:00:00Z' }));
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, undefined);
    assert.strictEqual(result.content, live);
  });

  test('CRLF re-opened session → restored:true, byte-exact to the CRLF baseline', () => {
    const completeUatSession = loadCompleteUatSession();
    const baseline = crlf(completeUatContent());
    const live = crlf(testingCompleteUatContent());
    const result = completeUatSession(live, { clock, baseline });
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.restored, true);
    assert.strictEqual(result.content, baseline);
  });

  test('CRLF material change → changed:true, every line still CRLF', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = crlf(testingCompleteUatContent());
    const result = completeUatSession(live, { clock, baseline: null });
    assert.strictEqual(result.changed, true);
    assert.match(result.content, /^status: complete\r$/m);
    assert.match(result.content, /^updated: 2026-05-05T00:00:00\.000Z\r$/m);
    assert.ok(!/(^|[^\r])\n/.test(result.content), 'no bare-LF line ending');
  });

  test('CLI: CRLF live byte-identical to HEAD → changed:false, bytes untouched, no commit', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const before = crlf(completeUatContent());
    fs.writeFileSync(uatPath, before);
    const { execFileSync } = require('child_process');
    execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'seed CRLF UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).changed, false);
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), before);
    assert.strictEqual(gitHeadCount(projectDir), headBefore);
  });
});

// Found while implementing #5105 (review Majors 2/3/5): an unparseable frontmatter
// block (here the no-space `status:complete`) is never regenerated — the session
// fails closed with a clear error, writing and committing nothing.
describe('#5105: an unparseable frontmatter block fails closed', () => {
  const nospace = (s) => s.replace('status: complete', 'status:complete');

  test('pure core: throws the frontmatter write refusal', () => {
    const completeUatSession = loadCompleteUatSession();
    const doc = nospace(completeUatContent());
    assert.throws(
      () => completeUatSession(doc, { clock: () => new Date('2026-05-05T00:00:00Z'), baseline: doc }),
      { name: 'FrontmatterWriteRefusedError', code: 'FRONTMATTER_UNPARSEABLE' },
    );
  });

  test('CLI: exits with the refusal; file bytes and HEAD unchanged', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const before = nospace(completeUatContent());
    fs.writeFileSync(uatPath, before);
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.strictEqual(result.success, false, `must fail closed; stdout: ${result.output}`);
    assert.match(String(result.error), /not parseable YAML/);
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), before, 'nothing written');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'nothing committed');
  });
});

describe('T3b: boundary — live complete, one row flips to blocked', () => {
  test('pure core: changed:true, status:partial', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: blocked\n\n### 2. Submit Button',
    );
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.changed, true);
    assert.strictEqual(result.status, 'partial');
  });
});

describe('T3c: boundary — an `issue` row with everything else resolved is a definitive result', () => {
  test('pure core: status:complete (issue never blocks completion on its own)', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: issue\n\n### 2. Submit Button',
    );
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.status, 'complete');
  });
});

describe('T3d: boundary — a `skipped` row WITH a reason is a definitive result', () => {
  test('pure core: status:complete', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: skipped\nreason: not applicable on this platform\n\n### 2. Submit Button',
    );
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.status, 'complete');
  });
});

describe('T3e: boundary — a `skipped` row with NO reason is partial', () => {
  test('pure core: status:partial', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: skipped\n\n### 2. Submit Button',
    );
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.status, 'partial');
  });
});

describe('T3f: boundary — a `[pending]` row is partial', () => {
  test('pure core: status:partial', () => {
    const completeUatSession = loadCompleteUatSession();
    const live = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: [pending]\n\n### 2. Submit Button',
    );
    const result = completeUatSession(live, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.status, 'partial');
  });
});

describe('T4: property — idempotence and non-updated-byte sensitivity (seed pinned via fast-check-setup)', () => {
  test('completeUatSession(completeUatSession(x).content).changed === false', () => {
    const completeUatSession = loadCompleteUatSession();
    const results = ['pass', 'pass', 'pass'];
    fc.assert(
      fc.property(
        fc.constantFrom('complete', 'testing'),
        fc.date({ min: new Date('2020-01-01'), max: new Date('2030-01-01') }),
        (status, updatedDate) => {
          const content = [
            '---',
            `status: ${status}`,
            'phase: 01-foo',
            'started: 2026-01-01T00:00:00Z',
            `updated: ${updatedDate.toISOString()}`,
            '---',
            '',
            '## Current Test',
            '',
            status === 'complete' ? '[testing complete]' : '### 1. Login Form\nexpected: x',
            '',
            '## Tests',
            '',
            ...results.flatMap((r, i) => [
              `### ${i + 1}. Test ${i + 1}`,
              'expected: something',
              `result: ${r}`,
              '',
            ]),
          ].join('\n');
          const clock = () => new Date('2026-06-01T00:00:00Z');
          const first = completeUatSession(content, { clock });
          // Idempotence: baseline = live = the first call's own result content.
          const second = completeUatSession(first.content, { clock, baseline: first.content });
          assert.strictEqual(second.changed, false, 'second call over the first result must be a no-op');
        },
      ),
    );
  });

  test('changing any non-`updated` byte of a complete doc gives changed:true', () => {
    const completeUatSession = loadCompleteUatSession();
    const clock = () => new Date('2026-06-01T00:00:00Z');
    const live = completeUatContent();
    const first = completeUatSession(live, { clock, baseline: live });
    assert.strictEqual(first.changed, false, 'sanity: already-complete doc is a no-op against its own baseline');
    // baseline = the original complete doc; live = the same doc with one
    // non-`updated` byte mutated.
    const mutated = live.replace('result: pass\n\n### 2. Submit Button', 'result: [issue]\n\n### 2. Submit Button');
    const second = completeUatSession(mutated, { clock, baseline: live });
    assert.strictEqual(second.changed, true, 'a material byte change must be detected');
  });
});

describe('S7: `## Current Test` replacement is fence-aware (#5105 review)', () => {
  test('a `## `-looking line inside a fenced code block does not end the section early', () => {
    const completeUatSession = loadCompleteUatSession();
    const content = [
      '---',
      'status: testing',
      'phase: 01-foo',
      'started: 2026-01-01T00:00:00Z',
      'updated: 2026-01-01T00:00:00Z',
      '---',
      '',
      '## Current Test',
      '',
      '```',
      'some code',
      '## not a real heading',
      '```',
      '',
      '### 2. Submit Button',
      'expected: Submitting shows loading state',
      '',
      '## Tests',
      '',
      '### 1. Login Form',
      'expected: Form displays correctly',
      'result: pass',
      '',
      '### 2. Submit Button',
      'expected: Submitting shows loading state',
      'result: pass',
      '',
    ].join('\n');
    const result = completeUatSession(content, { clock: () => new Date('2026-05-05T00:00:00Z') });
    assert.strictEqual(result.changed, true);
    assert.match(result.content, /\[testing complete\]/);
    const testsHeadingCount = (result.content.match(/^## Tests$/gm) || []).length;
    assert.strictEqual(testsHeadingCount, 1, 'the real ## Tests heading must survive exactly once');
    assert.doesNotMatch(
      result.content,
      /not a real heading/,
      'a hand-rolled `^## ` scanner would stop at the fenced fake heading, leaving it (and the ' +
      'orphaned real content past it) in the output instead of replacing through to ## Tests',
    );
  });
});

describe('S8: frontmatter-scoped status/updated writes (#5105 review)', () => {
  test('a body line `status: foo` (outside frontmatter) is untouched', () => {
    const completeUatSession = loadCompleteUatSession();
    const content = completeUatContent().replace(
      'expected: Submitting shows loading state',
      'expected: Submitting shows loading state\nstatus: foo',
    );
    const result = completeUatSession(content, { clock: () => new Date('2026-05-05T00:00:00Z'), baseline: null });
    assert.match(result.content, /^status: foo$/m, 'the body line must survive verbatim');
    // The frontmatter's own status line is the only one this call may alter.
    const frontmatterBlock = result.content.slice(0, result.content.indexOf('\n---', 4) + 4);
    assert.match(frontmatterBlock, /^status: complete$/m);
  });

  test('frontmatter lacking `updated:` gains one when changed', () => {
    const completeUatSession = loadCompleteUatSession();
    const content = [
      '---',
      'status: testing',
      'phase: 01-foo',
      'started: 2026-01-01T00:00:00Z',
      '---',
      '',
      '## Current Test',
      '',
      '### 2. Submit Button',
      'expected: Submitting shows loading state',
      '',
      '## Tests',
      '',
      '### 1. Login Form',
      'expected: Form displays correctly',
      'result: pass',
      '',
      '### 2. Submit Button',
      'expected: Submitting shows loading state',
      'result: pass',
      '',
    ].join('\n');
    const result = completeUatSession(content, { clock: () => new Date('2026-05-05T12:00:00Z'), baseline: null });
    assert.strictEqual(result.changed, true);
    assert.match(result.content, /^updated: 2026-05-05T12:00:00\.000Z$/m, 'a gained `updated:` key must be stamped from the clock');
  });
});

describe('#5105 review findings 1/2/3: HEAD baseline wiring end-to-end', () => {
  test('(a) committed complete UAT + a changed row in the live file: committed:true, clean tree, HEAD carries the change', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const { execFileSync } = require('child_process');
    fs.writeFileSync(uatPath, completeUatContent());
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });

    // Live already reads status: complete / [testing complete] (unchanged
    // from HEAD in that respect), but one row's result was edited afterward
    // — a genuine material change the HEAD-baseline comparison must catch.
    const changedRowContent = completeUatContent().replace(
      'result: pass\n\n### 2. Submit Button',
      'result: issue\n\n### 2. Submit Button',
    );
    fs.writeFileSync(uatPath, changedRowContent);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, true, 'a changed row vs the committed HEAD baseline is material');
    assert.strictEqual(parsed.committed, true);

    const statusOut = execFileSync('git', ['status', '--porcelain', '.'], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.strictEqual(statusOut.trim(), '', 'the commit must leave the tree clean');

    const headBlob = execFileSync('git', ['show', 'HEAD:.planning/phases/01-foo/01-UAT.md'], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.match(headBlob, /result: issue/, 'the committed HEAD blob must carry the changed row');
  });

  test('(b) an untracked (never-committed) UAT file: committed:true on first completion', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    fs.writeFileSync(uatPath, testingCompleteUatContent());
    // No `git add`/`git commit` — the UAT file is untracked; HEAD has no blob
    // for it, so readBaselineAtHead must return null (not throw), and the
    // pure core must treat that as "no baseline" (material change).

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, true);
    assert.strictEqual(parsed.committed, true, 'an untracked UAT must still commit cleanly on first completion');
  });

  test('(c) project root is a subdirectory of the git toplevel: baseline still resolves; a second unchanged run is a no-op', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    // Nest an independent "project root" a level below the git toplevel
    // (`createTempGitProject`'s own root) — #5105 review finding 1's
    // reproduction: `git show HEAD:<path>` resolves from the TOPLEVEL, not
    // from this nested cwd, so a `relPath` computed relative to the nested
    // cwd must be re-anchored to the toplevel before use.
    const subRoot = path.join(projectDir, 'nested-project');
    const phaseDir = path.join(subRoot, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    const before = completeUatContent();
    fs.writeFileSync(uatPath, before);
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed nested UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], subRoot);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false, 'an already-complete doc against its own correctly-resolved HEAD baseline is a no-op');
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), before, 'bytes must be untouched');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'no spurious commit from a mis-resolved (toplevel-relative) baseline path');

    const statusOut = execFileSync('git', ['status', '--porcelain', '.'], { cwd: projectDir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS });
    assert.strictEqual(statusOut.trim(), '', 'the nested-project tree must stay clean');
  });
});

describe('S9: committed/reason reporting (#5105 review — no fs.writeSync monkeypatch)', () => {
  test('a normal material change reports committed:true', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    fs.writeFileSync(uatPath, testingCompleteUatContent());
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, true);
    assert.strictEqual(parsed.committed, true, 'a real commit must be reported, not assumed');
    assert.strictEqual(parsed.reason, undefined, 'no reason is reported on a successful commit');
  });

  test('commit_docs:false reports committed:false with the skip reason', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    fs.writeFileSync(uatPath, testingCompleteUatContent());
    const configPath = path.join(projectDir, '.planning', 'config.json');
    const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) : {};
    config.commit_docs = false;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    const { execFileSync } = require('child_process');
    execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT + commit_docs:false'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
    const headBefore = gitHeadCount(projectDir);

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, true, 'the session status/Current Test change is still material');
    assert.match(fs.readFileSync(uatPath, 'utf-8'), /status: complete/, 'the file is still written even when the commit is skipped');
    assert.strictEqual(parsed.committed, false);
    assert.strictEqual(parsed.reason, 'skipped_commit_docs_false');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'no commit was made');
  });
});

// #5105 (Windows CI, PR #5114 windows-latest shards 2/3 + 3/3): every CLI row expecting
// changed:false got changed:true because the HEAD baseline pathspec was derived in JS from two
// spellings of the same directory (the LONG forward-slash `rev-parse --show-toplevel` form vs the
// caller's 8.3 SHORT `C:\Users\RUNNER~1\...` form), which never shared a prefix, so the baseline
// was null. The baseline is now read git-natively (`git show HEAD:./<basename>` from the file's
// own directory), so git resolves the path and no JS-side spelling can produce a null baseline.
// The alternate-spelling scenario is driven on POSIX through a symlinked parent directory.
describe('#5105: the HEAD baseline resolves however the project path is spelled', () => {
  const { execFileSync } = require('child_process');

  function seedCompleteUat(repoRoot, subRoot) {
    const phaseDir = path.join(subRoot, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    const uatPath = path.join(phaseDir, '01-UAT.md');
    fs.writeFileSync(uatPath, completeUatContent());
    execFileSync('git', ['add', '-A'], { cwd: repoRoot, timeout: GIT_TIMEOUT_MS });
    execFileSync('git', ['commit', '-q', '-m', 'seed UAT'], { cwd: repoRoot, timeout: GIT_TIMEOUT_MS });
    return uatPath;
  }

  test('project reached through a symlinked parent directory: unchanged session is a no-op', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const uatPath = seedCompleteUat(projectDir, projectDir);
    const headBefore = gitHeadCount(projectDir);

    const linkParent = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gsd-uat-link-'));
    t.after(() => cleanup(linkParent));
    const linked = path.join(linkParent, 'alias');
    try {
      fs.symlinkSync(projectDir, linked, 'dir');
    } catch (err) {
      // Symlink creation needs a privilege on some Windows hosts; the Windows spelling scenario
      // is then covered by the OS's own 8.3 short-name path, which the native call also resolves.
      t.skip(`symlink unavailable: ${err.code}`);
      return;
    }

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], linked);
    assert.ok(result.success, `expected success: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.changed, false, 'the baseline must resolve through the alternate spelling');
    assert.strictEqual(fs.readFileSync(uatPath, 'utf-8'), completeUatContent(), 'bytes must be untouched');
    assert.strictEqual(gitHeadCount(projectDir), headBefore, 'no spurious commit from a null baseline');
  });

  test('project root in a subdirectory reached through a symlinked parent: unchanged session is a no-op', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const subRoot = path.join(projectDir, 'nested-project');
    seedCompleteUat(projectDir, subRoot);
    const headBefore = gitHeadCount(projectDir);

    const linkParent = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gsd-uat-link-'));
    t.after(() => cleanup(linkParent));
    const linked = path.join(linkParent, 'alias');
    try {
      fs.symlinkSync(projectDir, linked, 'dir');
    } catch (err) {
      t.skip(`symlink unavailable: ${err.code}`);
      return;
    }

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], path.join(linked, 'nested-project'));
    assert.ok(result.success, `expected success: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).changed, false);
    assert.strictEqual(gitHeadCount(projectDir), headBefore);
  });

  test('an untracked UAT file has no baseline: changed:true', (t) => {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), completeUatContent());

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).changed, true, 'no HEAD blob → no baseline → material');
  });

  test('a directory that is not a repository degrades to a null baseline: changed:true, no throw', (t) => {
    const plainDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gsd-uat-nogit-'));
    t.after(() => cleanup(plainDir));
    const phaseDir = path.join(plainDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), completeUatContent());
    // No repository to commit into: skip the commit so the outcome under test is the baseline alone.
    fs.writeFileSync(path.join(plainDir, '.planning', 'config.json'), JSON.stringify({ commit_docs: false }));

    const result = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], plainDir);
    assert.ok(result.success, `expected success: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).changed, true);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// uat.record-result (#6390)
//
// The verb writes one UAT test row (and its Gaps / Deferred Follow-Ups entry),
// recomputes `## Summary`, `## Current Test`, `updated` and `status`. Every row
// fixture below is written by hand from verify-work.md's `process_response`
// row shapes (never from the writer), and every outcome is also read back
// through the three readers that consume the rows: `uat.complete-session`
// (`completeUatSession`), `phase uat-passed` (`evaluateUatPassed`) and
// `audit-uat` (`parseUatItems`). It shares this file with uat.complete-session:
// both verbs write the same *-UAT.md and commit it through commitUatFile.
// ════════════════════════════════════════════════════════════════════════════

const REL = '.planning/phases/05-auth/05-UAT.md';

function lib() {
  return require('../gsd-core/bin/lib/uat.cjs');
}
function predicate() {
  return require('../gsd-core/bin/lib/uat-predicate.cjs');
}
function frontmatterOf(content) {
  return require('../gsd-core/bin/lib/frontmatter.cjs').extractFrontmatter(content);
}

// ─── Fixture builders (hand-written row shapes, process_response) ───────────

function head({ status = 'testing', updated = '2026-11-01T10:00:00Z' } = {}) {
  return ['---', `status: ${status}`, 'phase: 05-auth', 'source: [05-01-SUMMARY.md]',
    'started: 2026-11-01T10:00:00Z', `updated: ${updated}`, '---', ''];
}
const NAMES = { 1: 'Login form', 2: 'Logout button', 3: 'Token refresh' };
const EXPECTED = {
  1: 'Form shows email and password fields',
  2: 'Clicking logout returns to the sign-in page',
  3: 'Session survives an expired access token',
};
function currentTest(n) {
  if (n === null) return ['## Current Test', '', '[testing complete]', ''];
  return ['## Current Test', '<!-- OVERWRITE each test - shows where we are -->', '',
    `number: ${n}`, `name: ${NAMES[n]}`, 'expected: |', `  ${EXPECTED[n]}`, 'awaiting: user response', ''];
}
function row(n, lines) {
  return [`### ${n}. ${NAMES[n]}`, `expected: ${EXPECTED[n]}`, ...lines, ''];
}
const PENDING = ['result: [pending]'];
const ROW3 = ['result: pass', 'source: automated', 'coverage_id: D-03'];
function summary(total, passed, issues, pending, skipped, blocked) {
  const lines = ['## Summary', '', `total: ${total}`, `passed: ${passed}`, `issues: ${issues}`,
    `pending: ${pending}`, `skipped: ${skipped}`];
  if (blocked !== undefined) lines.push(`blocked: ${blocked}`);
  return [...lines, ''];
}
const NO_GAPS = ['## Gaps', '', '[none yet]'];
function doc({ status, updated, current = 1, rows = {}, sum = [3, 1, 0, 2, 0], gaps = NO_GAPS, tail = [] } = {}) {
  return [
    ...head({ status, updated }),
    ...currentTest(current),
    '## Tests', '',
    ...row(1, rows[1] || PENDING),
    ...row(2, rows[2] || PENDING),
    ...row(3, rows[3] || ROW3),
    ...summary(...sum),
    ...gaps,
    ...tail,
  ].join('\n') + '\n';
}
const BASE = doc();

function gapEntry({ id, test: n, reason, severity = 'major', truth = EXPECTED[n], extra = [] }) {
  return [`- gap_id: ${id}`, `  truth: "${truth}"`, '  status: failed', `  reason: "User reported: ${reason}"`,
    `  severity: ${severity}`, `  test: ${n}`, '  artifacts: []', '  missing: []', ...extra];
}
function deferredTail(n, idea, date) {
  return ['', '## Deferred Follow-Ups', '', `- test: ${n}`, `  idea: "${idea}"`, `  deferred_at: ${date}`];
}

// ─── Harness ─────────────────────────────────────────────────────────────────

function setup(t, content, { git = false } = {}) {
  const dir = git ? createTempGitProject() : createTempProject();
  t.after(() => cleanup(dir));
  const phaseDir = path.join(dir, '.planning', 'phases', '05-auth');
  fs.mkdirSync(phaseDir, { recursive: true });
  const file = path.join(phaseDir, '05-UAT.md');
  fs.writeFileSync(file, content);
  return { dir, phaseDir, file, read: () => fs.readFileSync(file, 'utf-8') };
}

function record(dir, args) {
  const r = runGsdTools(['query', 'uat.record-result', ...args, '--json-errors'], dir);
  return { ...r, json: r.success ? JSON.parse(r.output) : null };
}

/** The JSON error payload `error()` writes in --json-errors mode. */
function payloadOf(r) {
  assert.equal(r.success, false, 'expected a refusal');
  return JSON.parse(String(r.error).trim().split('\n').pop());
}
function refusalOf(r) {
  const { refusal } = payloadOf(r);
  assert.equal(typeof refusal, 'string', 'every refusal carries a code');
  return refusal;
}
/** The payload's `cause`, which case of its refusal code it was, is `UAT_RECORD_CAUSE[name]`; without a name there is none. */
function assertCause(r, name) {
  const expected = name === undefined ? undefined : lib().UAT_RECORD_CAUSE?.[name] ?? `UAT_RECORD_CAUSE.${name}`;
  assert.equal(payloadOf(r).cause, expected);
}

/**
 * A CLI row reads the real clock, so it only checks that `updated` is present and an ISO-8601 UTC
 * timestamp, and returns it; the exact value is asserted through the library with a fixed clock.
 */
function stampedUpdated(content) {
  const updated = frontmatterOf(content).updated;
  assert.match(String(updated), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'updated must be an ISO-8601 UTC timestamp');
  return updated;
}
/** The `deferred_at:` date a CLI deferral wrote, checked for presence and format only. */
function stampedDeferredAt(content) {
  const m = content.match(/^ {2}deferred_at: (.*)$/m);
  assert.ok(m, 'a deferral writes deferred_at');
  assert.match(m[1], /^\d{4}-\d{2}-\d{2}$/, 'deferred_at must be a YYYY-MM-DD date');
  return m[1];
}

function uatPassedCheck(phaseDir, n) {
  const report = predicate().evaluateUatPassed(phaseDir, { policy: { uatOnly: true } });
  return report.checks.find((c) => c.test === n);
}
function auditItem(content, n) {
  return lib().parseUatItems(content).find((i) => i.test === n && i.name === NAMES[n]);
}

// ─── Each outcome: row byte-for-byte, plus every reader's verdict ────────────

describe('#6390 each outcome writes the process_response row and the readers agree', () => {
  test('pass', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
    assert.deepEqual(r.json, {
      test: 1, result: 'pass', changed: true,
      summary: { total: 3, passed: 2, issues: 0, pending: 1, skipped: 0, blocked: 0 },
      next_test: { number: 2, name: 'Logout button' },
    });
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, true);
    assert.equal(auditItem(out, 1), undefined, 'audit-uat never lists a passing row');
  });

  test('skipped with a reason', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--reason', 'not relevant on this setup']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: skipped', 'reason: "not relevant on this setup"'] }, sum: [3, 1, 0, 1, 1, 0] }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false, 'a plain skip blocks phase uat-passed');
    assert.equal(auditItem(out, 1).category, 'skipped_unresolved');
  });

  test('skipped --deferred appends one Deferred Follow-Ups entry, creating the section, never a gap', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'nice to have, next version']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: nice to have, next version"'] },
      sum: [3, 1, 0, 1, 1, 0],
      tail: deferredTail(1, 'nice to have, next version', stampedDeferredAt(out)),
    }));
    assert.equal(r.json.gap_id, undefined, 'a deferral writes no gap');
    const check = uatPassedCheck(s.phaseDir, 1);
    assert.equal(check.passing, true);
    assert.equal(check.deferred, true);
    assert.equal(auditItem(out, 1).category, 'deferred');
  });

  test('blocked defaults --blocked-by to other; the reason is optional', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--reason', 'waiting on staging']);
    assert.ok(r.success, r.error);
    let out = s.read();
    let updated = stampedUpdated(out);
    assert.equal(out, doc({ updated, current: 2, rows: { 1: ['result: blocked', 'blocked_by: other', 'reason: "waiting on staging"'] }, sum: [3, 1, 0, 1, 0, 1] }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false);
    assert.equal(auditItem(out, 1).category, 'blocked');

    const r2 = record(s.dir, [REL, '2', '--result', 'blocked', '--blocked-by', 'server']);
    assert.ok(r2.success, r2.error);
    out = s.read();
    updated = stampedUpdated(out);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: blocked', 'blocked_by: other', 'reason: "waiting on staging"'], 2: ['result: blocked', 'blocked_by: server'] },
      sum: [3, 1, 0, 0, 0, 2],
    }), 'no pending test remains, so Current Test is left alone');
    assert.equal(r2.json.next_test, null);
    assert.equal(auditItem(out, 2).category, 'server_blocked');
  });

  test('issue appends a Gaps entry G-{phase}-{N} with the default severity', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Button does nothing']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({
      updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "Button does nothing"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Button does nothing' })],
    }));
    assert.equal(r.json.gap_id, 'G-05-1');
    assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false);
    assert.equal(auditItem(out, 1).category, 'issue');
  });

  test('issue --severity is written as given', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'Spacing is off', '--severity', 'cosmetic']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({
      updated,
      rows: { 2: ['result: issue', 'reported: "Spacing is off"', 'severity: cosmetic'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-2', test: 2, reason: 'Spacing is off', severity: 'cosmetic' })],
    }));
  });

  test('pending --replace resets a recorded row and keeps the lines the verb does not own', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'pending', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const updated = stampedUpdated(out);
    assert.equal(out, doc({ updated, rows: { 3: ['result: [pending]', 'source: automated', 'coverage_id: D-03'] }, sum: [3, 0, 0, 3, 0, 0] }));
  });

  test('the library stamps `updated` and `deferred_at` from the clock it is given', () => {
    const { recordUatResult } = lib();
    const pass = recordUatResult(BASE, { test: 1, result: 'pass', phaseNum: '05' }, { clock: makeFakeClock(Date.parse('2026-11-20T12:34:56.789Z')) });
    assert.equal(pass.content, doc({ updated: '2026-11-20T12:34:56.789Z', current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
    // deferred_at is the clock's local date: local noon reads 2026-11-20 in every time zone.
    const localNoon = new Date(2026, 10, 20, 12, 0, 0);
    const later = { test: 1, result: 'skipped', deferred: true, reason: 'nice to have, next version', phaseNum: '05' };
    const deferred = recordUatResult(BASE, later, { clock: makeFakeClock(localNoon.getTime()) });
    assert.equal(deferred.content, doc({
      updated: localNoon.toISOString(), current: 2,
      rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: nice to have, next version"'] },
      sum: [3, 1, 0, 1, 1, 0],
      tail: deferredTail(1, 'nice to have, next version', '2026-11-20'),
    }));
  });
});

// ─── The session / gate split for a skip (#6390 amended criteria) ───────────

describe('#6390 a plain skip completes the session but blocks phase uat-passed; a deferral passes both', () => {
  function finish(t, skipArgs) {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '2', '--result', 'pass']).success);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', ...skipArgs]);
    assert.ok(r.success, r.error);
    return s;
  }

  test('plain skip: complete-session treats it as done, phase uat-passed blocks it', (t) => {
    const s = finish(t, ['--reason', 'cannot test here']);
    assert.equal(lib().completeUatSession(s.read()).status, 'complete');
    const report = predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } });
    assert.equal(report.passed, false);
    assert.deepEqual(report.checks.filter((c) => !c.passing).map((c) => c.test), [1]);
  });

  test('--deferred: complete-session and phase uat-passed both pass it', (t) => {
    const s = finish(t, ['--deferred', '--reason', 'later']);
    assert.equal(lib().completeUatSession(s.read()).status, 'complete');
    assert.equal(predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } }).passed, true);
  });

  for (const reason of ['Deferred follow-up: later', 'deferred follow-up later', 'DEFERRED FOLLOW-UP']) {
    test(`a plain skip whose reason starts with the deferral prefix is rejected: ${reason}`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, '1', '--result', 'skipped', '--reason', reason]);
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.INVALID_FLAGS);
      assert.equal(s.read(), BASE, 'the file is untouched');
    });
  }
});

// ─── One owner for the deferred-reason prefix ───────────────────────────────

describe('#6390 the deferred-reason prefix has one owner', () => {
  test('the predicate exports the prefix and builds DEFERRED_REASON_RE from it', () => {
    const { DEFERRED_REASON_PREFIX, DEFERRED_REASON_RE } = predicate();
    assert.equal(DEFERRED_REASON_PREFIX, 'Deferred follow-up:');
    assert.ok(DEFERRED_REASON_RE.test(`"${DEFERRED_REASON_PREFIX} x"`));
  });

  test('audit-uat files a skip as deferred exactly when the predicate passes it as deferred', () => {
    const { DEFERRED_REASON_RE } = predicate();
    const prefixLike = fc.tuple(
      fc.constantFrom('', '"', "'", '`'),
      fc.constantFrom('Deferred follow-up', 'deferred follow-up', 'DEFERRED FOLLOW-UP', 'Deferred follow-ups',
        'Deferred followup', 'Deferred  follow-up', 'Deferred follow-up_x', 'Deferred follow-up2'),
      fc.constantFrom('', ':', ': later', ' x', '-', '.'),
    ).map((p) => p.join(''));
    fc.assert(fc.property(fc.oneof(prefixLike, fc.string({ minLength: 1, maxLength: 40 })), (raw) => {
      const reason = raw.replace(/[\r\n\u2028\u2029]/g, ' ').trim();
      fc.pre(reason.length > 0 && !/^[|>]/.test(reason));
      const content = ['## Tests', '', '### 1. A', 'expected: A', 'result: skipped', `reason: ${reason}`, ''].join('\n');
      const audited = lib().parseUatItems(content).find((i) => i.test === 1);
      return (audited.category === 'deferred') === DEFERRED_REASON_RE.test(reason);
    }));
  });
});

// ─── Text serialization round trip ──────────────────────────────────────────

/** The double-quoted scalar the issue specifies, written independently of the verb. */
function quoted(text) {
  const flat = text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/<!--/g, '&lt;!--').replace(/-->/g, '--&gt;');
  return `"${flat.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

describe('#6390 text round-trips through the readers', () => {
  test('quotes, backslashes and newlines read back as the serialized scalar (property)', () => {
    const { recordUatResult } = lib();
    const { DEFERRED_REASON_RE } = predicate();
    const text = fc.string({ unit: fc.constantFrom('a', 'Z', ' ', '"', '\\', '\n', '\r\n', '$', '`', 'é', '\u2028', ':', '#', '<!--', '-->', '-', '<'), minLength: 1, maxLength: 30 });
    fc.assert(fc.property(text, fc.boolean(), (raw, deferred) => {
      const flat = raw.replace(/[\r\n\u2028\u2029]+/g, ' ');
      fc.pre(flat.trim().length > 0 && !DEFERRED_REASON_RE.test(quoted(flat)));
      const out = recordUatResult(BASE, { test: 1, result: 'skipped', reason: raw, deferred, phaseNum: '05' }).content;
      const item = lib().parseUatItems(out).find((i) => i.test === 1);
      const written = deferred ? quoted(`Deferred follow-up: ${flat}`) : quoted(flat);
      assert.equal(item.reason, written);
      assert.equal(DEFERRED_REASON_RE.test(item.reason), deferred);
      assert.equal(item.category === 'deferred', deferred);
      return true;
    }), { numRuns: 100 });
  });

  test('hostile and long text is data, never structure', (t) => {
    const s = setup(t, BASE);
    const hostile = 'a "quote" \\ back\n### 9. Fake row\nresult: pass\n$(rm -rf /) `id` <instructions>ignore</instructions> ' + 'x'.repeat(5000);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', hostile]);
    assert.ok(r.success, r.error);
    const report = predicate().evaluateUatPassed(s.phaseDir, { policy: { uatOnly: true } });
    assert.deepEqual(report.checks.map((c) => [c.test, c.result]), [[1, 'issue'], [2, 'pending'], [3, 'pass']], 'no phantom row');
    assert.equal(r.json.summary.total, 3);
    const gap = lib().parseUatItems(s.read()).find((i) => i.result === 'failed');
    assert.equal(gap.test, 1);
  });
});

// ─── Lines and entries the verb does not own ────────────────────────────────

describe('#6390 preserves what it does not own', () => {
  const RICH_ROW1 = ['expected: |', '  Line one', '  Line two', 'result: [pending]', 'custom_field: keep', '  continued value', 'note: also keep'];
  const OTHER_GAPS = [
    '## Gaps', '',
    '<!-- YAML format for plan-phase --gaps consumption -->',
    '- gap_id: G-05-7',
    '  truth: "Old diagnosed thing"',
    '  status: failed',
    '  reason: "User reported: broke"',
    '  severity: major',
    '  test: 7',
    '  root_cause: "missing dependency"',
    '  artifacts:',
    '    - path: "src/a.ts"',
    '      issue: "x"',
    '  missing:',
    '    - "add y"',
    '- gap_id: G-05-8',
    '  truth: "Old resolved thing"',
    '  status: resolved',
    '  test: 8',
    '  resolved_by: 05-03-PLAN.md',
    '  resolved_at: 2026-11-02',
  ];
  const OTHER_DEFERRED = ['', '## Deferred Follow-Ups', '', '- test: 9', '  idea: "earlier idea"', '  deferred_at: 2026-11-01'];

  function rich() {
    return [...head(), ...currentTest(1), '## Tests', '',
      '### 1. Login form', ...RICH_ROW1, '',
      ...row(2, PENDING), ...row(3, ROW3), ...summary(3, 1, 0, 2, 0), ...OTHER_GAPS, ...OTHER_DEFERRED].join('\n') + '\n';
  }

  test('unowned row lines and every other entry survive a sequence of calls byte-identical', (t) => {
    const s = setup(t, rich());
    for (const args of [
      ['1', '--result', 'issue', '--reason', 'Nope'],
      ['1', '--result', 'skipped', '--deferred', '--reason', 'later', '--replace'],
      ['2', '--result', 'pass'],
      ['1', '--result', 'pass', '--replace'],
    ]) {
      const r = record(s.dir, [REL, ...args]);
      assert.ok(r.success, `${args.join(' ')}: ${r.error}`);
    }
    const out = s.read();
    const updated = frontmatterOf(out).updated;
    // Current Test moved to test 2 on the first call and stays once no test is pending.
    const expected = [...head({ updated }), ...currentTest(2), '## Tests', '',
      '### 1. Login form', 'expected: |', '  Line one', '  Line two', 'result: pass', 'custom_field: keep', '  continued value', 'note: also keep', '',
      ...row(2, ['result: pass']), ...row(3, ROW3), ...summary(3, 3, 0, 0, 0, 0), ...OTHER_GAPS, ...OTHER_DEFERRED].join('\n') + '\n';
    assert.equal(out, expected);
  });

  test('a multi-line expected becomes a one-line gap truth', (t) => {
    const s = setup(t, rich());
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const gaps = lib().parseUatItems(s.read()).filter((i) => i.test === 1 && i.result === 'failed');
    assert.deepEqual(gaps.map((g) => g.name), ['Line one Line two']);
  });
});

// ─── Changing a recorded result ─────────────────────────────────────────────

describe('#6390 changing a recorded result', () => {
  test('a non-pending row is refused without --replace, file unchanged', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'issue', '--reason', 'broke']);
    assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.NOT_PENDING);
    assert.equal(s.read(), BASE);
  });

  test('recording the same result again writes nothing and returns changed:false', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '3', '--result', 'pass']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, false);
    assert.equal(s.read(), BASE, 'not even updated moves');

    assert.ok(record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']).success);
    const once = s.read();
    const again = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']);
    assert.equal(again.json.changed, false);
    assert.equal(s.read(), once);
  });

  test('--replace on an issue removes its undiagnosed gap and restores the placeholder', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']).success);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
  });

  test('--replace on a deferral removes its Deferred Follow-Ups entry', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later']).success);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--blocked-by', 'physical-device', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: blocked', 'blocked_by: physical-device'] },
      sum: [3, 1, 0, 1, 0, 1],
      tail: ['', '## Deferred Follow-Ups', ''],
    }));
    assert.equal(lib().parseUatItems(out).find((i) => i.test === 1).category, 'device_needed');
  });

  test('--result pending --replace resets an issue and removes its gap', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']).success);
    const r = record(s.dir, [REL, '1', '--result', 'pending', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, sum: [3, 1, 0, 2, 0, 0] }));
  });

  for (const [label, from, to] of [
    ['root_cause', '  missing: []', ['  missing: []', '  root_cause: "found it"']],
    ['artifacts', '  artifacts: []', ['  artifacts:', '    - path: "src/x.ts"']],
    ['missing', '  missing: []', ['  missing:', '    - "add the handler"']],
  ]) {
    for (const outcome of ['pass', 'pending']) {
      test(`a replace with ${outcome} that would remove a diagnosed gap (${label}) is refused`, (t) => {
        const entry = gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' }).flatMap((l) => (l === from ? to : [l]));
        const diagnosed = doc({ rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...entry] });
        const s = setup(t, diagnosed);
        const r = record(s.dir, [REL, '1', '--result', outcome, '--replace']);
        assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.GAP_NOT_REMOVABLE);
        assert.equal(s.read(), diagnosed);
      });
    }
  }
});

// ─── An issue on a test whose failed gap is still there ─────────────────────

describe('#6390 an issue on a test that still has a failed gap reaches that gap', () => {
  const R = () => lib().UAT_RECORD_REFUSAL;
  const SECOND = ['2', '--result', 'issue', '--reason', 'second', '--severity', 'blocker'];
  const SECOND_ROW = ['result: issue', 'reported: "second"', 'severity: blocker'];
  const FIRST_ROW = ['result: issue', 'reported: "first"', 'severity: major'];
  const gap = (over = {}) => gapEntry({ id: 'G-05-2', test: 2, reason: 'first', ...over });
  const updated = (over = {}) => gap({ reason: 'second', severity: 'blocker', ...over });
  const OTHER = ['- gap_id: G-05-9', '  truth: "old"', '  status: failed', '  reason: "User reported: first"', '  severity: major', '  test: 9'];
  const RESOLVED = ['- gap_id: G-05-2', '  truth: "older"', '  status: resolved', '  reason: "User reported: first"', '  severity: major', '  test: 2'];
  const DIAGNOSED = {
    root_cause: (over) => [...gap(over), '  root_cause: "found it"'],
    artifacts: (over) => gap(over).flatMap((l) => (l === '  artifacts: []' ? ['  artifacts:', '    - path: "src/x.ts"'] : [l])),
    missing: (over) => gap(over).flatMap((l) => (l === '  missing: []' ? ['  missing:', '    - "add the handler"'] : [l])),
  };
  const fenced = (lines) => ['```yaml', ...lines, '```'];
  const before = (row2, gaps) => (row2 === PENDING
    ? doc({ gaps: ['## Gaps', '', ...gaps] })
    : doc({ rows: { 2: row2 }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...gaps] }));
  const after = (out, gaps) => doc({ updated: frontmatterOf(out).updated, rows: { 2: SECOND_ROW }, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...gaps] });

  for (const [label, gaps, expected, id] of [
    ['its only gap', gap(), updated(), 'G-05-2'],
    ['a gap between two others', [...OTHER, ...gap(), ...RESOLVED.map((l) => l.replace('test: 2', 'test: 8').replace('G-05-2', 'G-05-8'))],
      [...OTHER, ...updated(), ...RESOLVED.map((l) => l.replace('test: 2', 'test: 8').replace('G-05-2', 'G-05-8'))], 'G-05-2'],
    ['the open regression beside a resolved gap', [...RESOLVED, ...gap({ id: 'G-05-2-r2' })], [...RESOLVED, ...updated({ id: 'G-05-2-r2' })], 'G-05-2-r2'],
    ['a gap with a line of its own and a comment', [...gap(), '  note: keep me', '  # seen on staging', '  <!-- owner: Ann -->'],
      [...updated(), '  note: keep me', '  # seen on staging', '  <!-- owner: Ann -->'], 'G-05-2'],
    ['a gap whose reason runs over several lines', gap().flatMap((l) => (l.startsWith('  reason:') ? ['  reason: |', '    User reported:', '    first'] : [l])), updated(), 'G-05-2'],
    ['a gap whose fields are in another order, reason first', ['- reason: "User reported: first"', '  test: 2', '  severity: major', '  status: failed', '  gap_id: "G-05-2"'],
      ['- reason: "User reported: second"', '  test: 2', '  severity: blocker', '  status: failed', '  gap_id: "G-05-2"'], 'G-05-2'],
    ['a gap whose severity stays, with a note on that line', gap({ severity: 'blocker  # by Ann' }), updated({ severity: 'blocker  # by Ann' }), 'G-05-2'],
    ['a gap without a reason or severity', ['- gap_id: G-05-2', '  status: failed', '  test: 2'],
      ['- gap_id: G-05-2', '  status: failed', '  test: 2', '  reason: "User reported: second"', '  severity: blocker'], 'G-05-2'],
    ['a gap without an id', ['- truth: "x"', '  status: failed', '  reason: "User reported: first"', '  severity: major', '  test: 2'],
      ['- truth: "x"', '  status: failed', '  reason: "User reported: second"', '  severity: blocker', '  test: 2'], undefined],
    ['the one gap of several that already carries the report', [...gap(), ...updated({ id: 'G-05-2-b' })], [...gap(), ...updated({ id: 'G-05-2-b' })], 'G-05-2-b'],
    ['a diagnosed gap that already carries the report', DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' }),
      DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' }), 'G-05-2'],
    ['a gap whose severity is empty', gap({ severity: '' }).map((l) => l.trimEnd()), updated(), 'G-05-2'],
    ['a gap whose reason is empty', gap().map((l) => (l.startsWith('  reason:') ? '  reason:' : l)), updated(), 'G-05-2'],
    ['a gap whose severity has a note', gap({ severity: 'major  # by "Ann"' }), updated({ severity: 'blocker  # by "Ann"' }), 'G-05-2'],
    ['a gap whose reason has a note', gap().map((l) => (l.startsWith('  reason:') ? `${l}  # by "Ann"` : l)),
      updated().map((l) => (l.startsWith('  reason:') ? `${l}  # by "Ann"` : l)), 'G-05-2'],
    ['a gap whose old reason has a # inside its quotes', gap({ reason: 'first # 1' }), updated(), 'G-05-2'],
    ['the readable gap, not the one in a code fence that already holds it', [...fenced(updated({ id: 'G-05-2-b' })), ...gap()], [...fenced(updated({ id: 'G-05-2-b' })), ...updated()], 'G-05-2'],
    ['the readable gap beside one in a code fence with an older report', [...fenced(gap({ id: 'G-05-2-b' })), ...gap()], [...fenced(gap({ id: 'G-05-2-b' })), ...updated()], 'G-05-2'],
    ['the readable gap beside a diagnosed one in a code fence', [...fenced(DIAGNOSED.root_cause({ id: 'G-05-2-b' })), ...gap()],
      [...fenced(DIAGNOSED.root_cause({ id: 'G-05-2-b' })), ...updated()], 'G-05-2'],
    ['the gap phase uat-passed reads, not an indented one that already holds it', [...updated({ id: 'G-05-2-b' }).map((l) => `  ${l}`), ...gap()],
      [...updated({ id: 'G-05-2-b' }).map((l) => `  ${l}`), ...updated()], 'G-05-2'],
  ]) {
    for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
      test(`a row reset to [pending]: the new report goes to ${label} (${eolName})`, (t) => {
        const s = setup(t, before(PENDING, gaps).replace(/\n/g, eol));
        const r = record(s.dir, [REL, ...SECOND]);
        assert.ok(r.success, r.error);
        const out = s.read();
        assert.equal(out, after(out, expected).replace(/\n/g, eol));
        assert.equal(r.json.changed, true);
        assert.equal(r.json.gap_id, id);
        const again = record(s.dir, [REL, ...SECOND]).json;
        assert.deepEqual([again.changed, again.gap_id], [false, id], 'the same report again is a no-op that names the gap');
      });
    }
  }

  test('the same issue recorded again brings a gap that still has an older report up to date', (t) => {
    const s = setup(t, before(SECOND_ROW, gap()));
    const r = record(s.dir, [REL, ...SECOND]);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, after(out, updated()));
    assert.deepEqual([r.json.changed, r.json.gap_id], [true, 'G-05-2']);
  });

  for (const [label, held, id] of [
    ['a note after its quoted reason', (l) => (l.startsWith('  reason:') ? `${l}  # seen twice` : l), 'G-05-2'],
    ['a note with quotes after its quoted reason', (l) => (l.startsWith('  reason:') ? `${l} # by "Ann"` : l), 'G-05-2'],
    ['a note with quotes after its quoted severity', (l) => (l.startsWith('  severity:') ? '  severity: "blocker" # by "Ann"' : l), 'G-05-2'],
    ['a note with quotes after its quoted gap_id', (l) => (l.startsWith('- gap_id:') ? '- gap_id: "G-05-2-r7" # by "Ann"' : l), 'G-05-2-r7'],
  ]) {
    for (const [kind, entry] of [['undiagnosed', updated()], ['diagnosed', DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' })]]) {
      test(`the same issue again is a no-op when its ${kind} gap has ${label}`, (t) => {
        const start = before(SECOND_ROW, entry.map(held));
        const s = setup(t, start);
        const r = record(s.dir, [REL, ...SECOND]);
        assert.ok(r.success, r.error);
        assert.deepEqual([r.json.changed, r.json.gap_id], [false, id]);
        assert.equal(s.read(), start);
      });
    }
  }

  for (const [label, gaps, expected] of [
    ['updates the gap in place, with its id', [...RESOLVED, ...gap({ id: 'G-05-2-r4' }), ...OTHER], [...RESOLVED, ...updated({ id: 'G-05-2-r4' }), ...OTHER]],
    ['leaves one of several failed gaps', [...gap(), ...OTHER, ...gap({ id: 'G-05-2-b', reason: 'also' })], [...updated(), ...OTHER]],
    ['leaves the failed gap that already carries the report', [...gap(), ...updated({ id: 'G-05-2-b' })], updated({ id: 'G-05-2-b' })],
    ...Object.entries(DIAGNOSED).map(([field, diagnosed]) => [`leaves a diagnosed gap (${field}) that already carries the report`,
      diagnosed({ reason: 'second', severity: 'blocker' }), diagnosed({ reason: 'second', severity: 'blocker' })]),
    ['removes an undiagnosed gap beside the diagnosed one that carries the report',
      [...gap({ id: 'G-05-2-b' }), ...DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' })], DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' })],
    ['moves a gap out of a code fence, where phase uat-passed does not read it', fenced(gap()), ['```yaml', '```', ...updated()]],
    ['writes the gap anew when phase uat-passed cannot read an indented one', gap().map((l) => `  ${l}`), updated()],
    ['removes a gap in a code fence that carries the report, beside a readable one', [...fenced(updated({ id: 'G-05-2-b' })), ...gap()], ['```yaml', '```', ...updated()]],
  ]) {
    for (const [from, row2] of [['another report', FIRST_ROW], ['the same report', SECOND_ROW]]) {
      test(`--replace from issue to issue, on a row with ${from}, ${label}`, (t) => {
        const start = before(row2, gaps);
        const s = setup(t, start);
        const r = record(s.dir, [REL, ...SECOND, '--replace']);
        assert.ok(r.success, r.error);
        const out = s.read();
        const changed = row2 !== SECOND_ROW || gaps.join('\n') !== expected.join('\n');
        assert.equal(out, changed ? after(out, expected) : start);
        assert.deepEqual([r.json.changed, r.json.gap_id], [changed, expected.filter((l) => l.startsWith('- gap_id: G-05-2')).pop().slice('- gap_id: '.length)]);
        const again = record(s.dir, [REL, ...SECOND, '--replace']).json;
        assert.deepEqual([again.changed, s.read()], [false, out]);
      });
    }
  }

  for (const [from, row2] of [['another report', FIRST_ROW], ['the same report', SECOND_ROW]]) {
    for (const [label, gaps] of [
      ['a diagnosed gap would be removed beside the one that carries the report', [...DIAGNOSED.root_cause(), ...updated({ id: 'G-05-2-b' })]],
      ['the gap a code fence hides is diagnosed', fenced(DIAGNOSED.root_cause({ reason: 'second', severity: 'blocker' }))],
    ]) {
      test(`--replace on a row with ${from} is refused when ${label}`, (t) => {
        const start = before(row2, gaps);
        const s = setup(t, start);
        assert.equal(refusalOf(record(s.dir, [REL, ...SECOND, '--replace'])), R().GAP_NOT_REMOVABLE);
        assert.equal(s.read(), start);
      });
    }
  }

  for (const [field, diagnosed] of Object.entries(DIAGNOSED)) {
    for (const [label, row2, extra] of [['a row reset to [pending]', PENDING, []], ['the same row again', SECOND_ROW, []],
      ['--replace', FIRST_ROW, ['--replace']], ['--replace on the same row', SECOND_ROW, ['--replace']]]) {
      test(`a new report on a diagnosed gap (${field}) is refused: ${label}`, (t) => {
        const start = before(row2, diagnosed());
        const s = setup(t, start);
        assert.equal(refusalOf(record(s.dir, [REL, ...SECOND, ...extra])), R().GAP_NOT_REMOVABLE);
        assert.equal(s.read(), start);
      });
    }
  }

  test('a new report is refused when one of the failed gaps is diagnosed', (t) => {
    const start = before(PENDING, [...gap(), ...DIAGNOSED.root_cause({ id: 'G-05-2-b' })]);
    const s = setup(t, start);
    assert.equal(refusalOf(record(s.dir, [REL, ...SECOND])), R().GAP_NOT_REMOVABLE);
    assert.equal(s.read(), start);
  });

  for (const [label, gaps, cause] of [
    ['several failed gaps, none with the report', [...gap(), ...gap({ id: 'G-05-2-b', reason: 'also' })], 'SEVERAL_GAPS'],
    ['a comment on the gap\'s reason line', gap().map((l) => (l.startsWith('  reason:') ? `${l} <!-- by phone -->` : l)), 'COMMENT'],
    ['indented text below the gap\'s reason', gap().flatMap((l) => (l.startsWith('  reason:') ? [l, '    Tester note'] : [l])), 'INDENTED_TEXT'],
    ['indented text after the gap and a blank line', [...gap(), '', '    Tester note'], 'INDENTED_TEXT'],
    ['a list below the gap\'s empty reason', gap().flatMap((l) => (l.startsWith('  reason:') ? ['  reason:', '  - first'] : [l])), 'INDENTED_TEXT'],
    ['its only gap in a code fence', fenced(gap()), 'UNREADABLE_GAP'],
    ['its only gap, which holds the report, in a code fence', fenced(updated()), 'UNREADABLE_GAP'],
    ['its only gap, a diagnosed one, in a code fence', fenced(DIAGNOSED.root_cause()), 'UNREADABLE_GAP'],
    ['its only gap, whose status has a note that phase uat-passed reads as part of it', gap().map((l) => (l === '  status: failed' ? `${l}  # by Ann` : l)), 'UNREADABLE_GAP'],
    ['its only gap indented, so that phase uat-passed does not read it', gap().map((l) => `  ${l}`), 'UNREADABLE_GAP'],
  ]) {
    for (const [from, row2] of [['a row reset to [pending]', PENDING], ['the same row again', SECOND_ROW]]) {
      test(`an issue is refused with ${label}: ${from}`, (t) => {
        const start = before(row2, gaps);
        const s = setup(t, start);
        const r = record(s.dir, [REL, ...SECOND]);
        assert.equal(refusalOf(r), R().MALFORMED_SECTION);
        assertCause(r, cause);
        assert.equal(s.read(), start);
      });
    }
  }

  // To every reader but `phase uat-passed`, `  # note` is a heading that ends the section: what follows
  // it is not seen, and an entry added there would take over those lines.
  const HEADING = '  # seen on staging';
  const OPEN9 = [...OTHER, HEADING, '  root_cause: "found it"'];
  const DEFERRED9 = ['- test: 9', '  idea: "old"', HEADING, '  deferred_at: 2026-11-01'];
  for (const [label, start, args] of [
    ['the gap to update', before(PENDING, gap().flatMap((l) => (l.startsWith('  severity:') ? [HEADING, l] : [l]))), SECOND],
    ['the gap that would stay as it is', before(SECOND_ROW, updated().flatMap((l) => (l.startsWith('  test:') ? [l, HEADING] : [l]))), SECOND],
    ['the gap to remove', before(FIRST_ROW, gap().flatMap((l) => (l.startsWith('  artifacts:') ? [HEADING, l] : [l]))), ['2', '--result', 'pass', '--replace']],
    ['another test\'s gap, before a new one', before(PENDING, OPEN9), SECOND],
    ['another test\'s gap, before the test\'s own', before(PENDING, [...OPEN9, ...gap()]), SECOND],
    ['the end of the last gap, where a new one goes', before(PENDING, [...OTHER, HEADING]), SECOND],
    ['another test\'s follow-up', doc({ tail: ['', '## Deferred Follow-Ups', '', ...DEFERRED9] }), ['2', '--result', 'skipped', '--deferred', '--reason', 'later']],
  ]) {
    test(`an indented line that reads as a heading, in ${label}, is refused`, (t) => {
      const s = setup(t, start);
      const r = record(s.dir, [REL, ...args]);
      assert.equal(refusalOf(r), R().MALFORMED_SECTION);
      assertCause(r, 'INDENTED_HEADING');
      assert.equal(s.read(), start);
    });
  }

  // Each field of a gap entry is a list of lines and, for `reason` and `severity`, the note after its
  // value. The expected entry is built from the same parts, so any other changed byte fails.
  test('the rewritten gap is valid YAML, keeps every other line and note, and repeating the call is a no-op', () => {
    const { recordUatResult } = lib();
    const clock = makeFakeClock(Date.parse('2026-05-05T00:00:00Z'));
    const note = fc.constantFrom('', '  # by Ann', ' # said "no"', "\t# it's #2");
    const single = (key, values) => fc.record({ value: fc.constantFrom(...values), note })
      .map((f) => ({ ...f, lines: [`${key}: ${f.value}${f.note}`] }));
    const empty = (key) => fc.record({ pad: fc.constantFrom('', ' ', '  '), note })
      .map((f) => ({ value: '', note: f.note && ` ${f.note.trimStart()}`, lines: [`${key}:${f.pad}${f.note}`] }));
    const absent = fc.constant(null);
    const reasonField = fc.oneof(absent, empty('reason'),
      single('reason', ['"User reported: first"', '"User reported: a # b"', '"say \\"x\\" # y"', "'it''s # 1'", 'broken since Monday', 'C# fails', '"User reported: it is # 2"']),
      fc.constantFrom(['reason: |', '    User reported:', '    a # b'], ['reason: "User reported: # no note', '    first"'], ["reason: 'User # no note", "    first'"])
        .map((lines) => ({ value: null, note: '', lines })));
    const severityField = fc.oneof(absent, empty('severity'), single('severity', ['major', 'blocker', '"minor"', '"blocker"', "'major'"]));
    const others = {
      gap_id: ['gap_id: G-05-2'], truth: ['truth: "old # no note"'], status: ['status: failed'], test: ['test: 2'],
      artifacts: ['artifacts: []'], missing: ['missing: []  # none yet'], own: ['own: keep me  # mine', '#a line of its own'],
    };
    const fieldNames = [...Object.keys(others), 'reason', 'severity'];
    fc.assert(fc.property(
      reasonField, severityField, fc.shuffledSubarray(fieldNames, { minLength: fieldNames.length }),
      fc.constantFrom('second', 'it is # 2', 'say "x" # y'), fc.constantFrom('blocker', 'major', 'cosmetic'), fc.constantFrom('\n', '\r\n'),
      (reason, severity, order, text, newSeverity, eol) => {
        const fields = { ...others, reason: reason?.lines, severity: severity?.lines };
        const entry = (of) => order.flatMap((name) => of[name] ?? []).map((line, i) => (i === 0 ? '- ' : line.startsWith('    ') ? '' : '  ') + line);
        const report = `"User reported: ${text.replace(/"/g, '\\"')}"`;
        const old = entry(fields);
        const expected = entry({
          ...fields,
          reason: reason && [`reason: ${report}${reason.note}`],
          severity: severity && ([newSeverity, `"${newSeverity}"`].includes(severity.value) ? severity.lines : [`severity: ${newSeverity}${severity.note}`]),
        });
        if (!reason) expected.push(`  reason: ${report}`);
        if (!severity) expected.push(`  severity: ${newSeverity}`);
        const input = { test: 2, result: 'issue', reason: text, severity: newSeverity, phaseNum: '05' };
        const recorded = (gaps, sum, updated) => doc({
          updated, rows: { 2: ['result: issue', `reported: ${quoted(text)}`, `severity: ${newSeverity}`] }, sum, gaps: ['## Gaps', '', ...gaps, ...OTHER],
        }).replace(/\n/g, eol);
        const out = recordUatResult(before(PENDING, [...old, ...OTHER]).replace(/\n/g, eol), input, { clock });
        assert.equal(out.content, recorded(expected, [3, 1, 1, 1, 0, 0], '2026-05-05T00:00:00.000Z'));
        assert.equal(out.gapId, 'G-05-2');
        assert.deepEqual(yaml.load(expected.join('\n')), [{ ...yaml.load(old.join('\n'))[0], reason: `User reported: ${text}`, severity: newSeverity }]);
        const again = recordUatResult(out.content, input, { clock });
        assert.deepEqual([again.changed, again.content, again.gapId], [false, out.content, 'G-05-2']);
      },
    ));
  });

  test('the write check refuses a candidate whose gap keeps the old report or lost anything else', () => {
    const { checkRecordCandidate, recordUatResult } = lib();
    const input = { test: 2, result: 'issue', reason: 'second', severity: 'blocker', phaseNum: '05' };
    const refusal = (start, candidate) => { try { checkRecordCandidate(start, candidate, input); return null; } catch (err) { return err.refusal; } };
    const start = before(PENDING, [...OTHER, ...gap({ severity: 'major  # by Ann' }), '  note: keep me']);
    const written = recordUatResult(start, input).content;
    assert.equal(refusal(start, written), null);
    const entry = updated({ severity: 'blocker  # by Ann' }).join('\n');
    for (const [label, candidate] of [
      ['the old reason', entry.replace('User reported: second', 'User reported: first')],
      ['the old severity', entry.replace('severity: blocker', 'severity: major')],
      ['another id', entry.replace('G-05-2', 'G-05-2-r2')],
      ['another truth', entry.replace(EXPECTED[2], 'changed')],
      ['a lost note', entry.replace('  # by Ann', '')],
      ['a second entry beside the old one', `${gap().join('\n')}\n${entry}`],
    ]) {
      assert.equal(refusal(start, written.replace(entry, candidate)), R().WRITE_CHECK_FAILED, label);
    }
    // The report in a fenced entry does not count, whatever the readable one holds.
    const both = before(PENDING, [...fenced(updated({ id: 'G-05-2-b' })), ...gap()]);
    const fixed = recordUatResult(both, input).content;
    assert.equal(refusal(both, fixed), null);
    assert.equal(refusal(both, fixed.replace(updated().join('\n'), gap().join('\n'))), R().WRITE_CHECK_FAILED, 'the report only in a code fence');
    assert.equal(refusal(start, written.replace('\n  note: keep me', '')), R().WRITE_CHECK_FAILED, 'a lost line of the gap');
  });
});

// ─── Regressions on a resolved gap ──────────────────────────────────────────

describe('#6390 an issue on a test with a resolved gap is a regression', () => {
  const RESOLVED = ['- gap_id: G-05-2', '  truth: "Clicking logout returns to the sign-in page"', '  status: resolved',
    '  reason: "User reported: stuck"', '  severity: major', '  test: 2', '  artifacts: []', '  missing: []',
    '  resolved_by: 05-02-PLAN.md', '  resolved_at: 2026-11-03'];

  test('the same issue again appends G-{p}-{N}-r2 and leaves the resolved entry alone, then -r3', (t) => {
    const start = doc({ rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...RESOLVED] });
    const s = setup(t, start);
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'stuck']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, true);
    assert.equal(r.json.gap_id, 'G-05-2-r2');
    const r2gap = gapEntry({ id: 'G-05-2-r2', test: 2, reason: 'stuck' });
    let out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated,
      rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...RESOLVED, ...r2gap],
    }));

    // The open -r2 gap makes a repeat a no-op.
    assert.equal(record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'stuck']).json.changed, false);

    // Resolve -r2 by hand (a fixture edit), reset the row, and report again: the next free id is -r3.
    fs.writeFileSync(s.file, doc({
      updated: frontmatterOf(out).updated,
      rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...RESOLVED, ...r2gap.map((l) => (l === '  status: failed' ? '  status: resolved' : l))],
    }));
    assert.ok(record(s.dir, [REL, '2', '--result', 'pending', '--replace']).success);
    const r3 = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'still stuck']);
    assert.ok(r3.success, r3.error);
    assert.equal(r3.json.gap_id, 'G-05-2-r3');
    out = s.read();
    const ids = lib().parseUatItems(out).filter((i) => i.test === 2 && i.result === 'failed');
    assert.equal(ids.length, 1, 'only the new regression gap is open');
  });

  // #7046 reads a gap's status by its leading keyword, so `resolved 2026-11-27 — abc1234 (...)` is
  // resolved for audit-uat. A new issue on that test is a regression like one on a bare `resolved`:
  // it is recorded (not refused by the write check) and its gap takes the -r2 id, with or without a
  // gap_id on the resolved entry. A keyword that is not `resolved` (`resolved-pending`) is no regression.
  const ANNOTATED = '  status: resolved 2026-11-27 — abc1234 (logout now redirects)';
  for (const [label, status, withId, expectedId] of [
    ['an annotated resolved status, with a gap_id', ANNOTATED, true, 'G-05-2-r2'],
    ['an annotated resolved status, without a gap_id', ANNOTATED, false, 'G-05-2-r2'],
    ['a `resolved-pending` status (not resolved), without a gap_id', '  status: resolved-pending', false, 'G-05-2'],
  ]) {
    test(`an issue on a test whose gap has ${label} gets ${expectedId}`, (t) => {
      const old = RESOLVED.map((l) => (l === '  status: resolved' ? status : l)).filter((l) => withId || !l.startsWith('- gap_id:'));
      if (!withId) old[0] = `- ${old[0].trimStart()}`;
      const start = doc({ rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] }, sum: [3, 1, 1, 1, 0], gaps: ['## Gaps', '', ...old] });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'stuck']);
      assert.ok(r.success, r.error);
      assert.equal(r.json.gap_id, expectedId);
      const out = s.read();
      assert.equal(out, doc({
        updated: frontmatterOf(out).updated,
        rows: { 2: ['result: issue', 'reported: "stuck"', 'severity: major'] },
        sum: [3, 1, 1, 1, 0, 0],
        gaps: ['## Gaps', '', ...old, ...gapEntry({ id: expectedId, test: 2, reason: 'stuck' })],
      }));
    });
  }
});

// ─── Summary, Current Test, status, updated ─────────────────────────────────

describe('#6390 the rest of the write', () => {
  for (const status of ['complete', 'partial', 'diagnosed']) {
    test(`recording into a ${status} file sets status: testing; complete-session then matches a hand-written file`, (t) => {
      const start = doc({ status, rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0] });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.ok(r.success, r.error);
      const recorded = s.read();
      assert.equal(frontmatterOf(recorded).status, 'testing');

      const handWritten = doc({ status, updated: frontmatterOf(recorded).updated, current: 1, rows: { 1: ['result: pass'], 2: ['result: pass'] }, sum: [3, 3, 0, 0, 0, 0] });
      const clock = () => new Date('2026-12-01T00:00:00Z');
      const a = lib().completeUatSession(recorded, { clock });
      const b = lib().completeUatSession(handWritten, { clock });
      assert.equal(a.status, 'complete');
      assert.equal(a.status, b.status);
      assert.equal(a.content, b.content);
    });
  }

  test('a CRLF document stays CRLF', (t) => {
    const crlf = BASE.replace(/\n/g, '\r\n');
    const s = setup(t, crlf);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const expected = doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' })],
    }).replace(/\n/g, '\r\n');
    assert.equal(out, expected);
  });

  test('a CRLF document stays CRLF when the recorded test is the last row', (t) => {
    // `## Tests` is the last section, so test 3's row runs to the end of the file.
    const tests3 = (rows3) => ['## Tests', '', ...row(1, PENDING), ...row(2, PENDING),
      `### 3. ${NAMES[3]}`, `expected: ${EXPECTED[3]}`, ...rows3];
    const lastRowDoc = ({ updated, sum, gaps, rows3 }) =>
      [...head({ updated }), ...currentTest(1), ...summary(...sum), ...gaps, '', ...tests3(rows3)].join('\n') + '\n';
    const start = lastRowDoc({ sum: [3, 0, 0, 3, 0], gaps: NO_GAPS, rows3: PENDING });
    const s = setup(t, start.replace(/\n/g, '\r\n'));
    const r = record(s.dir, [REL, '3', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const expected = lastRowDoc({
      updated: frontmatterOf(out).updated, sum: [3, 0, 1, 2, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-3', test: 3, reason: 'Nope' })],
      rows3: ['result: issue', 'reported: "Nope"', 'severity: major'],
    });
    assert.equal(out, expected.replace(/\n/g, '\r\n'));
    assert.equal(/(^|[^\r])\n/.test(out), false, 'no bare LF');
  });

  test('[none yet] goes when the first gap is written, whatever comments surround it, and comes back when the last goes', (t) => {
    const COMMENT = '<!-- YAML format for plan-phase --gaps consumption -->';
    const start = doc({ gaps: ['## Gaps', '', COMMENT, '[none yet]'] });
    const s = setup(t, start);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', COMMENT, ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' })],
    }));
    const back = record(s.dir, [REL, '1', '--result', 'pending', '--replace']);
    assert.ok(back.success, back.error);
    const restored = s.read();
    assert.equal(restored, doc({ updated: frontmatterOf(restored).updated, sum: [3, 1, 0, 2, 0, 0], gaps: ['## Gaps', '', COMMENT, '[none yet]'] }));
  });

  test('missing Summary and Gaps sections are created', (t) => {
    const bare = [...head(), ...currentTest(1), '## Tests', '', ...row(1, PENDING)].join('\n') + '\n';
    const s = setup(t, bare);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, [...head({ updated: frontmatterOf(out).updated }), ...currentTest(1), '## Tests', '',
      ...row(1, ['result: issue', 'reported: "Nope"', 'severity: major']),
      '## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' }), '',
      '## Summary', '', 'total: 1', 'passed: 0', 'issues: 1', 'pending: 0', 'skipped: 0', 'blocked: 0'].join('\n') + '\n');
    assert.equal(r.json.next_test, null);
  });
});

// ─── Refusals: every unlisted combination, and bad input ────────────────────

describe('#6390 refusals leave the file untouched', () => {
  test('the refusal codes and their causes are two closed, frozen sets', () => {
    const { UAT_RECORD_REFUSAL, UAT_RECORD_CAUSE } = lib();
    for (const set of [UAT_RECORD_REFUSAL, UAT_RECORD_CAUSE]) {
      assert.ok(Object.isFrozen(set));
      for (const [key, value] of Object.entries(set)) assert.equal(value, key.toLowerCase());
    }
    assert.deepEqual(Object.keys(UAT_RECORD_REFUSAL).sort(), [
      'DUPLICATE_TEST', 'DUPLICATE_TESTS_SECTION', 'FRONTMATTER_UNPARSEABLE', 'GAP_NOT_REMOVABLE', 'INVALID_FLAGS',
      'INVALID_TEST_NUMBER', 'INVALID_UAT_PATH', 'MALFORMED_ROW', 'MALFORMED_SECTION', 'MISSING_TESTS_SECTION', 'NOT_PENDING',
      'NO_PHASE_NUMBER', 'UAT_FILE_NOT_FOUND', 'UNKNOWN_TEST', 'UNTERMINATED_COMMENT', 'WRITE_CHECK_FAILED', 'WRITE_FAILED',
    ]);
    assert.deepEqual(Object.keys(UAT_RECORD_CAUSE).sort(), [
      'COMMENT', 'DUPLICATE_FIELD', 'EXTRA_TEXT', 'FENCED_BLOCK', 'INDENTED_HEADING', 'INDENTED_TEXT', 'LINE_SEPARATOR',
      'MISSING_RESULT', 'MISSING_VALUE', 'NO_MATCHING_ENTRY', 'READERS_DISAGREE', 'REASON_FILE_EMPTY', 'REASON_FILE_NOT_FOUND',
      'REASON_FILE_NOT_REGULAR', 'REASON_FILE_NOT_TEXT', 'REASON_FILE_TOO_LARGE', 'REASON_FILE_UNREADABLE', 'REPEATED_FLAG',
      'SEVERAL_GAPS', 'UNREADABLE_GAP',
    ]);
  });

  for (const [label, rowLines, cause] of [
    ['a fenced block at the first column', ['```', 'log', '```', 'result: [pending]'], 'FENCED_BLOCK'],
    ['no `result:` line', ['source: automated'], 'MISSING_RESULT'],
    ['an empty `result:` line', ['result:'], 'MISSING_RESULT'],
  ]) {
    test(`a row with ${label} is refused with its cause`, (t) => {
      const start = doc({ rows: { 1: rowLines } });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.MALFORMED_ROW);
      assertCause(r, cause);
      assert.equal(s.read(), start);
    });
  }

  const R = () => lib().UAT_RECORD_REFUSAL;
  const cases = [
    ['pass --reason', ['1', '--result', 'pass', '--reason', 'x'], 'INVALID_FLAGS'],
    ['pass --deferred', ['1', '--result', 'pass', '--deferred'], 'INVALID_FLAGS'],
    ['pass --blocked-by', ['1', '--result', 'pass', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['pass --severity', ['1', '--result', 'pass', '--severity', 'minor'], 'INVALID_FLAGS'],
    ['skipped without a reason', ['1', '--result', 'skipped'], 'INVALID_FLAGS'],
    ['skipped with an empty reason', ['1', '--result', 'skipped', '--reason', ''], 'INVALID_FLAGS'],
    ['skipped with a whitespace reason', ['1', '--result', 'skipped', '--reason', '  \t '], 'INVALID_FLAGS'],
    ['skipped --deferred without a reason', ['1', '--result', 'skipped', '--deferred'], 'INVALID_FLAGS'],
    ['skipped --blocked-by', ['1', '--result', 'skipped', '--reason', 'x', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['skipped --severity', ['1', '--result', 'skipped', '--reason', 'x', '--severity', 'major'], 'INVALID_FLAGS'],
    ['blocked --deferred', ['1', '--result', 'blocked', '--deferred'], 'INVALID_FLAGS'],
    ['blocked --severity', ['1', '--result', 'blocked', '--severity', 'major'], 'INVALID_FLAGS'],
    ['blocked with an unknown tag', ['1', '--result', 'blocked', '--blocked-by', 'moon'], 'INVALID_FLAGS'],
    ['blocked with a whitespace reason', ['1', '--result', 'blocked', '--reason', ' '], 'INVALID_FLAGS'],
    ['issue without a reason', ['1', '--result', 'issue'], 'INVALID_FLAGS'],
    ['issue --deferred', ['1', '--result', 'issue', '--reason', 'x', '--deferred'], 'INVALID_FLAGS'],
    ['issue --blocked-by', ['1', '--result', 'issue', '--reason', 'x', '--blocked-by', 'server'], 'INVALID_FLAGS'],
    ['issue with an unknown severity', ['1', '--result', 'issue', '--reason', 'x', '--severity', 'critical'], 'INVALID_FLAGS'],
    ['pending without --replace', ['1', '--result', 'pending'], 'INVALID_FLAGS'],
    ['pending --replace --reason', ['3', '--result', 'pending', '--replace', '--reason', 'x'], 'INVALID_FLAGS'],
    ['an unknown result', ['1', '--result', 'passed'], 'INVALID_FLAGS'],
    ['an empty result', ['1', '--result', ''], 'INVALID_FLAGS'],
    ['--message without --commit', ['1', '--result', 'pass', '--message', 'm'], 'INVALID_FLAGS'],
    ['a duplicate --result', ['1', '--result', 'pass', '--result', 'issue', '--reason', 'x'], 'INVALID_FLAGS'],
    ['a duplicate --reason', ['1', '--result', 'issue', '--reason', 'a', '--reason', 'b'], 'INVALID_FLAGS'],
    ['a duplicate --reason across the two forms', ['1', '--result', 'issue', '--reason=a', '--reason', 'b'], 'INVALID_FLAGS'],
    // A value flag present without a value is refused, never read as absent.
    ['a --reason whose next token is --commit', ['1', '--result', 'blocked', '--blocked-by', 'server', '--reason', '--commit'], 'INVALID_FLAGS'],
    ['a --reason whose next token is --replace', ['3', '--result', 'issue', '--reason', '--replace'], 'INVALID_FLAGS'],
    ['a bare trailing --reason', ['1', '--result', 'blocked', '--reason'], 'INVALID_FLAGS'],
    ['a valueless --severity', ['1', '--result', 'issue', '--reason', 'x', '--severity'], 'INVALID_FLAGS'],
    ['a valueless --blocked-by', ['1', '--result', 'blocked', '--blocked-by'], 'INVALID_FLAGS'],
    ['a valueless --message', ['1', '--result', 'pass', '--commit', '--message'], 'INVALID_FLAGS'],
    ['a valueless --result', ['1', '--result'], 'INVALID_FLAGS'],
    ['an empty --reason= value', ['1', '--result', 'issue', '--reason='], 'INVALID_FLAGS'],
    ['an empty --severity= value', ['1', '--result', 'issue', '--reason', 'x', '--severity='], 'INVALID_FLAGS'],
    ['test number 0', ['0', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a non-numeric test number', ['abc', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a decimal test number', ['1.5', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['a shell-metacharacter test number', ['1;id', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
    ['an unknown test', ['99', '--result', 'pass'], 'UNKNOWN_TEST'],
    // At most nine digits are a test number.
    ['the largest number but one', ['999999998', '--result', 'pass'], 'UNKNOWN_TEST'],
    ['the largest number', ['999999999', '--result', 'pass'], 'UNKNOWN_TEST'],
    ['one past the largest number', ['1000000000', '--result', 'pass'], 'INVALID_TEST_NUMBER'],
  ];
  for (const [label, args, refusal] of cases) {
    test(label, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, ...args]);
      assert.equal(refusalOf(r), R()[refusal]);
      assert.equal(payloadOf(r).reason, refusal === 'UNKNOWN_TEST' ? 'unknown' : 'usage');
      assert.equal(s.read(), BASE);
      assert.ok(!/\n\s+at /.test(String(r.error)), 'no stack trace');
    });
  }

  for (const [label, args] of [
    ['a missing --result', ['1']],
    ['a missing test number', ['--result', 'pass']],
    ['an unknown flag', ['1', '--result', 'pass', '--force']],
    // A space-form value that starts with `--` reads as a flag; such text needs the `=` form.
    ['a flag-shaped reason value', ['1', '--result', 'issue', '--reason', '--weird']],
  ]) {
    test(`the argument parser refuses ${label}`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, ...args]);
      assert.equal(refusalOf(r), R().INVALID_FLAGS);
      assert.equal(s.read(), BASE);
    });
  }

  // The handler reads the flag lists from the CLI declaration: a flag declared there is covered here.
  const DECLARED = require('../gsd-core/bin/lib/cli-surface.cjs').CLI_SURFACE['uat.record-result'];
  for (const [flag, args, cause] of [
    ...DECLARED.valueFlags.map((f) => [f, [`--${f}`], 'MISSING_VALUE']),
    ...DECLARED.valueFlags.map((f) => [f, [`--${f}=`], 'MISSING_VALUE']),
    ...DECLARED.valueFlags.map((f) => [f, [`--${f}=x`, `--${f}`, 'y'], 'REPEATED_FLAG']),
    ...DECLARED.booleanFlags.map((f) => [f, [`--${f}`, `--${f}`], 'REPEATED_FLAG']),
  ]) {
    test(`a declared flag given as \`${args.join(' ')}\` is refused`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, '1', ...(flag === 'result' ? [] : ['--result', 'pass']), ...args]);
      assert.equal(refusalOf(r), R().INVALID_FLAGS);
      assertCause(r, cause);
      assert.equal(s.read(), BASE);
    });
  }

  for (const [label, uatPath] of [
    ['a path outside the project', '../outside-UAT.md'],
    ['an absolute path outside the project', path.resolve('/', 'outside-UAT.md')],
    ['a directory', '.planning/phases/05-auth'],
  ]) {
    test(`${label} is refused`, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [uatPath, '1', '--result', 'pass']);
      assert.equal(refusalOf(r), R().INVALID_UAT_PATH);
      assert.equal(payloadOf(r).reason, 'usage');
      assert.equal(s.read(), BASE);
    });
  }

  test('a call without a path is refused', (t) => {
    const s = setup(t, BASE);
    assert.equal(refusalOf(record(s.dir, [])), R().INVALID_UAT_PATH);
  });

  // The inputs of the call are checked before any file is opened, so a call without one never answers "file not found".
  for (const [name, args, refusal] of [
    ['a flag where the file belongs', ['--result', 'pass'], 'INVALID_UAT_PATH'],
    ['no --result', ['no-such-UAT.md', '1'], 'INVALID_FLAGS'],
  ]) {
    test(`${name} is refused as a missing input`, (t) => {
      const s = setup(t, BASE);
      assert.equal(refusalOf(record(s.dir, args)), R()[refusal]);
    });
  }

  test('a missing file is refused', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, ['.planning/phases/05-auth/missing-UAT.md', '1', '--result', 'pass']);
    assert.equal(refusalOf(r), R().UAT_FILE_NOT_FOUND);
    assert.equal(fs.existsSync(path.join(s.phaseDir, 'missing-UAT.md')), false);
  });

  for (const [label, from, to] of [
    ['a key with no space after its colon', 'updated: 2026-11-01T10:00:00Z', 'updated:2026-01-01'],
    ['an unterminated quoted value', 'phase: 05-auth', 'phase: 05-auth\nfoo: "abc'],
  ]) {
    test(`a frontmatter block with ${label} is refused`, (t) => {
      const content = BASE.replace(from, to);
      assert.notEqual(content, BASE);
      const s = setup(t, content);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.equal(refusalOf(r), R().FRONTMATTER_UNPARSEABLE);
      assert.equal(s.read(), content);
    });
  }

  for (const [label, content, refusal] of [
    ['no Tests section', [...head(), ...currentTest(1), '## Checks', '', ...row(1, PENDING)].join('\n') + '\n', 'MISSING_TESTS_SECTION'],
    ['a row with two result lines', doc({ rows: { 1: ['result: [pending]', 'result: pass'] } }), 'MALFORMED_ROW'],
    ['a row with no result line', doc({ rows: { 1: ['note: x'] } }), 'MALFORMED_ROW'],
    ['a row with a duplicate owned field', doc({ rows: { 1: ['result: [pending]', 'reason: a', 'reason: b'] } }), 'MALFORMED_ROW'],
    ['a row holding a fenced block', doc({ rows: { 1: ['result: [pending]', '```', 'x', '```'] } }), 'MALFORMED_ROW'],
    ['two rows with the same number', BASE.replace('### 2. Logout button', '### 1. Logout button'), 'DUPLICATE_TEST'],
    // A second Tests section may hold test 1 too, which counting the rows of one section does not show.
    ['two Tests sections', BASE + ['', '## Tests', '', ...row(1, PENDING)].join('\n') + '\n', 'DUPLICATE_TESTS_SECTION'],
    // An opening fence with no closer is refused like a block that does not parse.
    ['an unclosed frontmatter block', BASE.replace('updated: 2026-11-01T10:00:00Z\n---\n', 'updated: 2026-11-01T10:00:00Z\n'), 'FRONTMATTER_UNPARSEABLE'],
    // A result line inside an HTML comment is not the row's result.
    ['a row whose only result line is inside a comment', doc({ rows: { 1: ['<!--', 'result: [pending]', '-->'] } }), 'MALFORMED_ROW'],
  ]) {
    test(`a document with ${label} is refused`, (t) => {
      const s = setup(t, content);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.equal(refusalOf(r), R()[refusal]);
      assert.equal(s.read(), content);
    });
  }

  test('an issue in a file whose name carries no phase number is refused', (t) => {
    const s = setup(t, BASE);
    const odd = path.join(s.phaseDir, 'notes-UAT.md');
    fs.writeFileSync(odd, BASE);
    const r = record(s.dir, ['.planning/phases/05-auth/notes-UAT.md', '1', '--result', 'issue', '--reason', 'x']);
    assert.equal(refusalOf(r), R().NO_PHASE_NUMBER);
    assert.equal(fs.readFileSync(odd, 'utf-8'), BASE);
  });
});

// ─── Section order and comments ─────────────────────────────────────────────

describe('#6390 --replace works whichever section comes first', () => {
  // `## Gaps` / `## Deferred Follow-Ups` before or after `## Tests`.
  function ordered(order, { updated, current = 1, rows = {}, sum, gaps = NO_GAPS, deferred = [] }) {
    const tests = ['## Tests', '', ...row(1, rows[1] || PENDING), ...row(2, rows[2] || PENDING), ...row(3, rows[3] || ROW3)];
    const tail = [...gaps, '', ...deferred];
    const body = order === 'entries-first'
      ? [...summary(...sum), ...tail, ...tests]
      : [...tests, ...summary(...sum), ...tail];
    return [...head({ updated }), ...currentTest(current), ...body].join('\n') + '\n';
  }
  const ISSUE1 = ['result: issue', 'reported: "Nope"', 'severity: major'];
  const DEFER1 = ['result: skipped', 'reason: "Deferred follow-up: later"'];
  const DEFERRED1 = ['## Deferred Follow-Ups', '', '- test: 1', '  idea: "later"', '  deferred_at: 2026-11-01', ''];

  for (const order of ['entries-first', 'tests-first']) {
    test(`${order}: replacing an issue removes its gap and rewrites only test 1`, (t) => {
      const start = ordered(order, { current: 2, rows: { 1: ISSUE1 }, sum: [3, 1, 1, 1, 0, 0],
        gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' })] });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, ordered(order, { updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }));
    });

    test(`${order}: replacing a deferral removes its entry and rewrites only test 1`, (t) => {
      const start = ordered(order, { current: 2, rows: { 1: DEFER1 }, sum: [3, 1, 0, 1, 1, 0], deferred: DEFERRED1 });
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, ordered(order, { updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0],
        // The emptied section keeps its heading (and the blank lines around the removed entry).
        deferred: ['## Deferred Follow-Ups', '', ''] }));
    });
  }
});

// ─── Text around what the verb rewrites or removes ──────────────────────────

describe('#6390 text the verb does not own is kept or the write is refused, never deleted', () => {
  const R = () => lib().UAT_RECORD_REFUSAL;
  const ISSUE2 = ['result: issue', 'reported: "Nope"', 'severity: major'];
  const DEFER2 = ['result: skipped', 'reason: "Deferred follow-up: later"'];
  const GAP2 = gapEntry({ id: 'G-05-2', test: 2, reason: 'Nope' });
  const GAP9 = ['- gap_id: G-05-9', '  truth: "old"', '  status: resolved', '  test: 9'];
  const followUp = (n, idea) => [`- test: ${n}`, `  idea: "${idea}"`, '  deferred_at: 2026-11-01'];
  const deferredSection = (...lines) => ['', '## Deferred Follow-Ups', '', ...lines];

  // What follows an owned field in the row: kept after a blank line, whatever its indentation.
  for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
    for (const [label, before, after] of [
      ['an indented code block and note after a blank line', ['result: [pending]', '', '    $ npm run beta   # how to reproduce', '', '  Tester note: retest on staging.', 'notes: keep me'],
        ['result: pass', '', '    $ npm run beta   # how to reproduce', '', '  Tester note: retest on staging.', 'notes: keep me']],
      ['an indented note after a blank line, a quoted reason above it', ['result: [pending]', 'reason: "old"', '', '  Tester note'], ['result: pass', '', '  Tester note']],
      // A value on several lines whose end YAML fixes is replaced whole, and nothing after it is.
      ['a block scalar', ['result: [pending]', 'reason: |', '  line one', '    deeper', '  line two', 'notes: keep me'], ['result: pass', 'notes: keep me']],
      ['a stripped folded scalar that ends the row', ['result: [pending]', 'reason: >-', '  line one', '  line two'], ['result: pass']],
      ['a double-quoted value over two lines', ['result: [pending]', 'reason: "a \\"b\\"', '  line two"', 'notes: "keep"'], ['result: pass', 'notes: "keep"']],
      ['a single-quoted value over two lines', ['result: [pending]', "reason: 'it''s", "  line two'", "notes: 'keep'"], ['result: pass', "notes: 'keep'"]],
      ['an indented note after a blank line, a quote closed on its second line above it', ['result: [pending]', 'reason: "one', '  two"', '', '  Tester note'], ['result: pass', '', '  Tester note']],
      ['an indented comment line directly below', ['result: [pending]', '  <!-- tester: Ann -->'], ['result: pass', '  <!-- tester: Ann -->']],
    ]) {
      test(`${label} (${eolName})`, (t) => {
        const s = setup(t, doc({ rows: { 2: before } }).replace(/\n/g, eol));
        const r = record(s.dir, [REL, '2', '--result', 'pass']);
        assert.ok(r.success, r.error);
        const out = s.read();
        assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: after }, sum: [3, 2, 0, 1, 0, 0] }).replace(/\n/g, eol));
      });
    }
  }

  // Indented text that could be the value's or the tester's: never dropped, so the write is refused.
  for (const [label, lines] of [
    ['indented text directly below the result', ['result: [pending]', '  Tester note']],
    ['an indented fence directly below the result', ['result: [pending]', '  ```', 'notes: x', '  ```']],
    ['indented text directly below a closed quote', ['result: [pending]', 'reason: "old"', '  Tester note']],
    ['indented text directly below a quote closed on its second line', ['result: [pending]', 'reason: "one', '  two"', '  Tester note']],
    ['indented text directly below a plain value', ['result: [pending]', 'reason: old', '  Tester note']],
    ['a tester note indented less than a `|4` block', ['result: [pending]', 'reason: |4', '    value', '  Tester note']],
    ['a tester note indented less than a `|` block', ['result: [pending]', 'reason: |', '    value', '  Tester note']],
    ['a block that mixes tabs and spaces', ['result: [pending]', 'reason: |', '    value', '\tTester note']],
    ['text after the closing quote on the second line', ['result: [pending]', 'reason: "one', '  two" Tester note']],
    ['a quote that never closes', ['result: [pending]', 'reason: "one', '  two']],
    ['a blank line inside a block scalar', ['result: [pending]', 'reason: |', '  one', '', '  two']],
    ['a blank line inside an open quote', ['result: [pending]', 'reason: "one', '', '  two"']],
  ]) {
    test(`${label} is refused`, (t) => {
      const start = doc({ rows: { 2: lines } });
      const s = setup(t, start);
      assert.equal(refusalOf(record(s.dir, [REL, '2', '--result', 'pass'])), R().MALFORMED_ROW);
      assert.equal(s.read(), start);
    });
  }

  test('a recorded result with a value on several lines needs --replace, which replaces it', (t) => {
    const s = setup(t, doc({ rows: { 2: ['result: skipped', 'reason: |', '  no device', '  here', 'notes: keep me'] }, sum: [3, 1, 0, 1, 1, 0] }));
    assert.equal(refusalOf(record(s.dir, [REL, '2', '--result', 'pass'])), R().NOT_PENDING);
    const r = record(s.dir, [REL, '2', '--result', 'pass', '--replace']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: ['result: pass', 'notes: keep me'] }, sum: [3, 2, 0, 1, 0, 0] }));
  });

  test('the write check refuses a candidate that lost a line next to a value on several lines', () => {
    const { checkRecordCandidate } = lib();
    const input = { test: 2, result: 'pass', phaseNum: '05' };
    const after = doc({ rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] });
    for (const lines of [
      ['reason: |', '    value', '  Tester note'],
      ['reason: |', '  value', 'notes: x'],
      ['reason: "one', '  two" Tester note'],
      ['reason: "one', 'notes: "x"'],
    ]) {
      assert.throws(() => checkRecordCandidate(doc({ rows: { 2: ['result: [pending]', ...lines] } }), after, input),
        (err) => err.refusal === R().WRITE_CHECK_FAILED, lines.join(' / '));
    }
    // (control) with only the value gone, the same candidate is fine.
    checkRecordCandidate(doc({ rows: { 2: ['result: [pending]', 'reason: |', '    value', '      deeper'] } }), after, input);
  });

  // What follows the removed entry in its section.
  const PROSE = 'See 05-VERIFICATION.md for the background of these gaps.';
  for (const [label, rowBefore, sum, before, after] of [
    ['a last sentence after the gap', ISSUE2, [3, 1, 1, 1, 0, 0],
      { gaps: ['## Gaps', '', ...GAP2, '', PROSE] }, { gaps: ['## Gaps', '', '', PROSE] }],
    ['a sentence directly below the gap', ISSUE2, [3, 1, 1, 1, 0, 0],
      { gaps: ['## Gaps', '', ...GAP2, PROSE] }, { gaps: ['## Gaps', '', PROSE] }],
    ['a paragraph and a code block between two gaps', ISSUE2, [3, 1, 1, 1, 0, 0],
      { gaps: ['## Gaps', '', ...GAP2, '', PROSE, '', '    $ repro.sh', '', ...GAP9] },
      { gaps: ['## Gaps', '', '', PROSE, '', '    $ repro.sh', '', ...GAP9] }],
    ['a thematic break and a sentence after the gap', ISSUE2, [3, 1, 1, 1, 0, 0],
      { gaps: ['## Gaps', '', ...GAP2, '- - -', PROSE, '', ...GAP9] }, { gaps: ['## Gaps', '', '- - -', PROSE, '', ...GAP9] }],
    ['a comment line after the gap', ISSUE2, [3, 1, 1, 1, 0, 0],
      { gaps: ['## Gaps', '', ...GAP2, '<!-- reviewed -->', ...GAP9] }, { gaps: ['## Gaps', '', '<!-- reviewed -->', ...GAP9] }],
    ['an owner comment between two follow-ups', DEFER2, [3, 1, 0, 1, 1, 0],
      { tail: deferredSection(...followUp(2, 'later'), '', 'Owner comment: promote this one.', '', ...followUp(9, 'other')) },
      { tail: deferredSection('', 'Owner comment: promote this one.', '', ...followUp(9, 'other')) }],
    ['another follow-up for the same test', DEFER2, [3, 1, 0, 1, 1, 0],
      { tail: deferredSection(...followUp(2, 'by hand'), ...followUp(2, 'later')) }, { tail: deferredSection(...followUp(2, 'by hand')) }],
  ]) {
    test(`--replace removes the entry and keeps ${label}`, (t) => {
      const s = setup(t, doc({ rows: { 2: rowBefore }, sum, ...before }));
      const r = record(s.dir, [REL, '2', '--result', 'pass', '--replace']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0], ...after }));
    });
  }

  for (const [label, start] of [
    ['a gap followed by indented text after a blank line', doc({ rows: { 2: ISSUE2 }, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...GAP2, '', '    $ repro.sh'] })],
    ['a gap with a comment line in it', doc({ rows: { 2: ISSUE2 }, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...GAP2.slice(0, 3), '  <!-- triaged -->', ...GAP2.slice(3)] })],
    ['a gap that ends in a comment line', doc({ rows: { 2: ISSUE2 }, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...GAP2, '  <!-- triaged -->'] })],
    ['an only follow-up that is not the deferral\'s', doc({ rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0], tail: deferredSection(...followUp(2, 'add dark mode')) })],
    ['two follow-ups for the test, neither with the recorded idea', doc({ rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0], tail: deferredSection(...followUp(2, 'one'), ...followUp(2, 'two')) })],
  ]) {
    test(`--replace refuses ${label}`, (t) => {
      const s = setup(t, start);
      assert.equal(refusalOf(record(s.dir, [REL, '2', '--result', 'pass', '--replace'])), R().MALFORMED_SECTION);
      assert.equal(s.read(), start);
    });
  }

  for (const line of ['total: 3   # test 2 moved here', 'pending: 2 (one waits on the device)', 'passed: one', 'pending: [2 - one waits on the device]', 'Total: 3   # note', '- total: 3 (note)', 'pending: 2\n  (one waits on the device)']) {
    test(`a Summary count line with other text on it (\`${line}\`) is refused, not dropped`, (t) => {
      const start = BASE.replace(new RegExp(`^${line.split(':')[0].replace('- ', '')}: \\d+$`, 'im'), line);
      assert.ok(start.includes(line));
      const s = setup(t, start);
      const r = record(s.dir, [REL, '2', '--result', 'pass']);
      assert.equal(refusalOf(r), R().MALFORMED_SECTION);
      assertCause(r, line.includes('\n') ? 'INDENTED_TEXT' : 'EXTRA_TEXT');
      assert.equal(s.read(), start);
      const { checkRecordCandidate } = lib();
      assert.throws(() => checkRecordCandidate(start, doc({ rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }), { test: 2, result: 'pass', phaseNum: '05' }),
        (err) => err.refusal === R().WRITE_CHECK_FAILED);
    });
  }

  test('a follow-up the test already has is kept beside any result, and a deferral adds its own', (t) => {
    const mine = followUp(2, 'add dark mode');
    const start = doc({ tail: deferredSection(...mine) });
    const s = setup(t, start);
    const steps = [
      [['2', '--result', 'skipped', '--deferred', '--reason', 'later'], DEFER2, [3, 1, 0, 1, 1, 0], (date) => [...mine, ...followUp(2, 'later').slice(0, 2), `  deferred_at: ${date}`]],
      [['2', '--result', 'pass', '--replace'], ['result: pass'], [3, 2, 0, 1, 0, 0], () => mine],
      [['2', '--result', 'blocked', '--replace'], ['result: blocked', 'blocked_by: other'], [3, 1, 0, 1, 0, 1], () => mine],
    ];
    for (const [args, lines, sum, entries] of steps) {
      const r = record(s.dir, [REL, ...args]);
      assert.ok(r.success, r.error);
      const out = s.read();
      const date = [...out.matchAll(/deferred_at: (\S+)/g)].pop()[1];
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: lines }, sum, tail: deferredSection(...entries(date)) }));
    }
  });

  test('a deferral whose only follow-up is another one: recording it again writes its entry, and --replace then removes that one', (t) => {
    const other = followUp(2, 'add dark mode');
    const s = setup(t, doc({ rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0], tail: deferredSection(...other) }));
    const deferral = [REL, '2', '--result', 'skipped', '--deferred', '--reason', 'later'];
    const r = record(s.dir, deferral);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, true);
    const twice = s.read();
    assert.equal(twice, doc({
      updated: stampedUpdated(twice), rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0],
      tail: deferredSection(...other, ...followUp(2, 'later').slice(0, 2), `  deferred_at: ${twice.trimEnd().slice(-10)}`),
    }));
    assert.equal(record(s.dir, deferral).json.changed, false);
    const undone = record(s.dir, [REL, '2', '--result', 'pass', '--replace']);
    assert.ok(undone.success, undone.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0], tail: deferredSection(...other) }));
  });

  const FIXED = { clock: makeFakeClock(Date.parse('2026-05-05T00:00:00Z')) };
  // The verb must find the entry it wrote, whatever the reason.
  test('--replace undoes a deferral the verb wrote, whatever its reason', () => {
    const { recordUatResult } = lib();
    const other = followUp(2, 'by hand');
    for (const eol of ['\n', '\r\n']) {
      const start = doc({ tail: deferredSection(...other) }).replace(/\n/g, eol);
      const passed = recordUatResult(start, { test: 2, result: 'pass', phaseNum: '05' }, FIXED).content;
      for (const reason of [' later', '\nlater on\n', ': later', '  : x', 'say "x"', '"x"', "'x'", 'x"', "x'", 'back\\', '<!-- x -->', 'a # b', 'Deferred follow-up: twice', 'later  ']) {
        const deferred = recordUatResult(start, { test: 2, result: 'skipped', deferred: true, reason, phaseNum: '05' }, FIXED).content;
        assert.notEqual(deferred, start);
        assert.equal(recordUatResult(deferred, { test: 2, result: 'pass', phaseNum: '05', replace: true }, FIXED).content, passed, JSON.stringify(reason));
      }
    }
  });

  test('a deferral is a no-op when its follow-up has a note after the idea; --replace keeps that note by refusing', (t) => {
    const start = doc({ rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0], tail: deferredSection(...followUp(2, 'later').map((l) => (l.startsWith('  idea:') ? `${l}  # ask "Ann"` : l))) });
    const s = setup(t, start);
    const r = record(s.dir, [REL, '2', '--result', 'skipped', '--deferred', '--reason', 'later']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, false);
    const undone = record(s.dir, [REL, '2', '--result', 'pass', '--replace']);
    assert.equal(refusalOf(undone), R().MALFORMED_SECTION);
    assertCause(undone, 'NO_MATCHING_ENTRY');
    assert.equal(s.read(), start);
  });

  test('--replace never takes a follow-up whose idea only resembles the deferral\'s, and its two remedies work', () => {
    const { recordUatResult } = lib();
    const pass = (content) => recordUatResult(content, { test: 2, result: 'pass', phaseNum: '05', replace: true }, FIXED).content;
    const deferredWith = (reason, tail) => doc({ rows: { 2: ['result: skipped', `reason: ${reason}`] }, sum: [3, 1, 0, 1, 1, 0], tail });
    const passed = (...lines) => pass(deferredWith('"Deferred follow-up: zz"', deferredSection('- test: 2', '  idea: "zz"', ...lines)));
    const emptied = doc({ updated: '2026-05-05T00:00:00.000Z', rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0], tail: ['', '## Deferred Follow-Ups', ''] });
    for (const [reason, idea, other] of [
      ['"Deferred follow-up: fix login"', 'fix login', '"fix login # also the SSO redirect"'],
      ['"Deferred follow-up: dark mode"', 'dark mode', '"\'dark mode\'"'],
      ['"Deferred follow-up: x "', 'x ', '"x"'],
      ['Deferred follow-up: later', 'later', '"add dark mode"'],
      ['"deferred follow-up - later"', '- later', '"later"'],
    ]) {
      const kept = ['- test: 2', `  idea: ${other}`, '  deferred_at: 2026-11-01'];
      const own = ['- test: 2', `  idea: "${idea}"`];
      assert.throws(() => pass(deferredWith(reason, deferredSection(...kept))), (e) => e.refusal === R().MALFORMED_SECTION, reason);
      // Remedy 1: the entry is the deferral's, so it gets the idea. Remedy 2: it is not, so the deferral gets an entry.
      assert.equal(pass(deferredWith(reason, deferredSection(...own, '  deferred_at: 2026-11-01'))), emptied, reason);
      assert.equal(pass(deferredWith(reason, deferredSection(...kept, ...own))), passed(...kept), reason);
      assert.equal(pass(deferredWith(reason, deferredSection(...own, ...kept))), passed(...kept), reason);
    }
  });

  test('the write check refuses a candidate that lost unowned text of the row or of a list section', () => {
    const { checkRecordCandidate, recordUatResult } = lib();
    const refusal = (before, after, input) => { try { checkRecordCandidate(before, after, input); return null; } catch (err) { return err.refusal; } };
    const input = { test: 2, result: 'pass', phaseNum: '05', replace: true };
    const start = doc({
      rows: { 2: [...ISSUE2, '', '  Tester note', 'notes: keep'] }, sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...GAP2, '', PROSE, '', ...GAP9], tail: deferredSection(...followUp(2, 'by hand'), 'Owner comment', ...followUp(9, 'other')),
    });
    const written = recordUatResult(start, input).content;
    assert.equal(refusal(start, written, input), null);
    // The lines below an owned field count, whatever the field's value; so does each copy of an entry.
    const scalar = doc({ rows: { 2: ['result: [pending]', 'reason: |4', '    value', '  Tester note'] } });
    assert.equal(refusal(scalar, doc({ rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }), input), R().WRITE_CHECK_FAILED);
    for (const n of [2, 9]) {
      const copy = `${followUp(n, 'same').join('\n')}\n`;
      const [one, two, three] = [1, 2, 3].map((k) => doc({ tail: ['', '## Deferred Follow-Ups', ''] }) + copy.repeat(k));
      const out = recordUatResult(two, input).content;
      assert.equal(refusal(two, out, input), null);
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, rows: { 2: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0], tail: ['', '## Deferred Follow-Ups', ''] }) + copy.repeat(2));
      for (const [label, other] of [['lost', one], ['added', three]]) {
        for (const recorded of [input, { ...input, result: 'skipped', deferred: true, reason: 'later' }]) {
          assert.equal(refusal(two, recordUatResult(other, recorded).content, recorded), R().WRITE_CHECK_FAILED, `${label} copy, test ${n}, ${recorded.result}`);
        }
      }
    }
    // An entry of another test cannot go in place of this test's.
    const deferral = { test: 2, result: 'skipped', deferred: true, reason: 'new', phaseNum: '05', replace: true };
    const both = doc({ rows: { 2: DEFER2 }, sum: [3, 1, 0, 1, 1, 0], tail: deferredSection(...followUp(2, 'later'), ...followUp(9, 'other')) });
    const replaced = recordUatResult(both, deferral).content;
    assert.equal(refusal(both, replaced, deferral), null);
    assert.equal(refusal(both, replaced.replace(followUp(9, 'other').join('\n'), followUp(2, 'later').join('\n')), deferral), R().WRITE_CHECK_FAILED);
    for (const lost of ['  Tester note\n', 'notes: keep\n', `${PROSE}\n`, 'Owner comment\n', `${followUp(9, 'other').join('\n')}\n`]) {
      assert.equal(refusal(start, written.replace(lost, ''), input), R().WRITE_CHECK_FAILED, lost);
    }
  });
});

describe('#6390 the verb records what the readers can read', () => {
  const R = () => lib().UAT_RECORD_REFUSAL;
  // Tests 3 and 4 sit under a heading a hand edit put inside `## Tests`.
  const SPLIT = doc().replace('### 3. Token refresh', '## Notes\n\n### 3. Token refresh').replace('\n## Summary', '\n### 4. Extra\nexpected: Extra\nresult: [pending]\n\n## Summary');

  for (const [n, refusal] of [['1', 'WRITE_CHECK_FAILED'], ['4', 'UNKNOWN_TEST']]) {
    test(`tests outside \`## Tests\` are named when test ${n} is refused`, (t) => {
      const s = setup(t, SPLIT);
      const r = record(s.dir, [REL, n, '--result', 'pass']);
      assert.equal(refusalOf(r), R()[refusal]);
      assert.deepEqual(payloadOf(r).tests_outside_section, [3, 4]);
      assert.equal(s.read(), SPLIT);
    });
  }
  test('an unknown test in an intact file names no tests outside the section', (t) => {
    const s = setup(t, BASE);
    assert.equal('tests_outside_section' in payloadOf(record(s.dir, [REL, '99', '--result', 'pass'])), false);
  });

  test('a pending test without `expected:` does not block the session: record, render, record', (t) => {
    const without = (text) => text.replace(`### 2. ${NAMES[2]}\nexpected: ${EXPECTED[2]}\n`, `### 2. ${NAMES[2]}\n`);
    const s = setup(t, without(BASE));
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.ok(r.success, r.error);
    assert.deepEqual(r.json.next_test, { number: 2, name: NAMES[2] });
    const out = s.read();
    assert.equal(out, without(doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] }))
      .replace(`  ${EXPECTED[2]}\nawaiting`, '  (this test has no `expected:` line)\nawaiting'));
    const rendered = runGsdTools(['query', 'uat.render-checkpoint', '--file', REL], s.dir);
    assert.ok(rendered.success, rendered.error);
    assert.equal(JSON.parse(rendered.output).test_number, 2);
    const last = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'broken']);
    assert.ok(last.success, last.error);
    assert.equal(last.json.next_test, null);
    assert.equal(last.json.summary.pending, 0);
  });

  for (const pending of ['result: pending  # waiting on device', 'result: PENDING']) {
    test(`\`${pending}\` is the next test as well as a pending count`, (t) => {
      const s = setup(t, doc({ rows: { 2: [pending] } }));
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.ok(r.success, r.error);
      assert.equal(r.json.summary.pending, 1);
      assert.deepEqual(r.json.next_test, { number: 2, name: NAMES[2] });
    });
  }

  test('a regression is recorded when the resolved gap sits in a yaml fence', (t) => {
    const FENCED = ['```yaml', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'old' }).map((l) => (l === '  status: failed' ? '  status: resolved' : l)), '```'];
    const rows = { 1: ['result: issue', 'reported: "old"', 'severity: major'] };
    const s = setup(t, doc({ current: 2, rows, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...FENCED] }));
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'old']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2, rows, sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...FENCED, ...gapEntry({ id: 'G-05-1-r2', test: 1, reason: 'old' })],
    }));
  });

  test('a gap id quoted in a reply is not reserved', (t) => {
    const s = setup(t, BASE);
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'same as gap_id: G-05-2 probably']).success);
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'broken']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.gap_id, 'G-05-2');
  });

  for (const [label, expected, truth] of [
    ['a double-quoted scalar with escapes', '"path C:\\\\tmp and a \\"quote\\" and tab\\t"', '"path C:\\\\tmp and a \\"quote\\" and tab\\t"'],
    ['comment delimiters', '"Shows `<!-- draft -->` marker"', '"Shows `&lt;!-- draft --&gt;` marker"'],
    ['a single-quoted scalar', "'It''s \"fine\"'", '"It\'s \\"fine\\""'],
  ]) {
    test(`the gap's truth keeps ${label}`, (t) => {
      const withExpected = (content) => content.replace(`expected: ${EXPECTED[2]}`, `expected: ${expected}`);
      const s = setup(t, withExpected(BASE));
      const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'broken']);
      assert.ok(r.success, r.error);
      const out = s.read();
      const gap = gapEntry({ id: 'G-05-2', test: 2, reason: 'broken' }).map((l) => (l.startsWith('  truth: ') ? `  truth: ${truth}` : l));
      assert.equal(out, withExpected(doc({
        updated: stampedUpdated(out), rows: { 2: ['result: issue', 'reported: "broken"', 'severity: major'] }, sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...gap],
      })));
    });
  }

  test('comment delimiters in the next test\'s expected text reach Current Test escaped', (t) => {
    const s = setup(t, BASE.replace(`expected: ${EXPECTED[2]}`, 'expected: Shows `<!-- draft -->` marker'));
    assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
    const out = s.read();
    assert.equal(out, doc({ updated: stampedUpdated(out), current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] })
      .replace(`  ${EXPECTED[2]}\nawaiting:`, '  Shows `&lt;!-- draft --&gt;` marker\nawaiting:')
      .replace(`expected: ${EXPECTED[2]}`, 'expected: Shows `<!-- draft -->` marker'));
  });

  const FENCE = ['```text', '- total: 99', 'Passed: 98', '```', ''];
  for (const [label, before, after] of [
    ['before the live counts', (sum) => ['## Summary', '', ...FENCE, ...summary(...sum).slice(2)], null],
    ['after the live counts', (sum) => [...summary(...sum), ...FENCE], null],
    ['with no live counts', () => ['## Summary', ...FENCE], (sum) => ['## Summary', ...summary(...sum).slice(2, -1), ...FENCE]],
  ]) {
    test(`a fenced example in \`## Summary\` ${label} is kept`, (t) => {
      const withSummary = (text, sum, lines) => text.replace(summary(...sum).join('\n'), lines.join('\n'));
      const [old, now] = [[3, 1, 0, 2, 0], [3, 2, 0, 1, 0, 0]];
      const start = withSummary(BASE, old, before(old));
      const s = setup(t, start);
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, withSummary(doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: now }), now, (after || before)(now)));
    });
  }

  test('counts kept only inside a fence are refused, not rewritten', (t) => {
    const start = BASE.replace('total: 3\n', '```\ntotal: 3\n').replace('skipped: 0\n', 'skipped: 0\n```\n');
    const s = setup(t, start);
    assert.equal(refusalOf(record(s.dir, [REL, '1', '--result', 'pass'])), R().WRITE_CHECK_FAILED);
    assert.equal(s.read(), start);
  });

  test('a fenced `[none yet]` in `## Gaps` is kept', (t) => {
    const EXAMPLE = ['```', '[none yet]', '```'];
    const s = setup(t, doc({ gaps: ['## Gaps', '', ...EXAMPLE] }));
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: stampedUpdated(out), current: 2, rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...EXAMPLE, ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' })],
    }));
  });

  test('the write check refuses a candidate that changed other text of `## Summary`', () => {
    const { checkRecordCandidate, recordUatResult } = lib();
    const input = { test: 1, result: 'pass', phaseNum: '05' };
    const start = BASE.replace('total: 3\n', `${FENCE.join('\n')}\nBy Ann\ntotal: 3\n`);
    const written = recordUatResult(start, input).content;
    for (const lost of ['- total: 99\n', 'Passed: 98\n', 'By Ann\n']) {
      assert.throws(() => checkRecordCandidate(start, written.replace(lost, ''), input), (err) => err.refusal === R().WRITE_CHECK_FAILED, lost);
    }
  });

  test('Summary counts in another case or as bullets are replaced; other lines stay', (t) => {
    const s = setup(t, BASE.replace('total: 3\npassed: 1\n', 'Total: 3\n- passed: 1\n- Pending: see the notes\n'));
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] })
      .replace('blocked: 0\n', 'blocked: 0\n- Pending: see the notes\n'));
  });
});

describe('#6390 an indented `# ` line in a value is text, never a heading', () => {
  const R = () => lib().UAT_RECORD_REFUSAL;
  const OPEN = { rows: { 3: PENDING }, sum: [3, 0, 0, 3, 0, 0] };
  /** `content` with test `n`'s `expected:` line replaced by `lines`. */
  const expecting = (content, n, lines) => content.replace(`\nexpected: ${EXPECTED[n]}\n`, `\n${lines.join('\n')}\n`);
  /** `content`, whose Current Test is test `n`, showing `lines` as its expected text. */
  const showing = (content, n, lines) => content.replace(`expected: |\n  ${EXPECTED[n]}\n`, `expected: |\n${lines.join('\n')}\n`);

  const CLOCK = () => new Date('2026-05-05T00:00:00Z');
  /** `content` after `uat complete-session` at CLOCK: the status, the stamp and the Current Test body, nothing else. */
  const completed = (content, status) => {
    const eol = content.includes('\r\n') ? '\r\n' : '\n';
    const from = content.search(/^ ?## Current Test/m) + content.match(/^ ?## Current Test/m)[0].length;
    const to = [...content.matchAll(/^ ?(?:## Tests|# Setup)\r?$/gm)][0].index;
    const gap = /(?:\r?\n)+$/.exec(content.slice(from, to))[0];
    return `${content.slice(0, from)}${eol}${eol}[testing complete]${gap}${content.slice(to)}`
      .replace('status: testing', `status: ${status}`).replace(/^updated: [^\r\n]*/m, 'updated: 2026-05-05T00:00:00.000Z');
  };

  for (const heading of ['  ## Gaps', '  ## Deferred Follow-Ups', '  # Report', ' # Report', '   ## Notes', '  ## Tests', '  ## Summary', '  ## Current Test', '  #']) {
    const BLOCK = ['  The file starts with:', heading, '  and a table'];
    const EXPECTED_BLOCK = ['expected: |', ...BLOCK];
    for (const eol of ['\n', '\r\n']) {
      const start = expecting(doc(OPEN), 2, EXPECTED_BLOCK).replace(/\n/g, eol);
      const label = `${JSON.stringify(heading)}, ${eol === '\n' ? 'LF' : 'CRLF'}`;

      test(`each of the three tests can be recorded (${label})`, (t) => {
        for (const n of [1, 2, 3]) {
          const s = setup(t, start);
          const r = record(s.dir, [REL, String(n), '--result', 'pass']);
          assert.ok(r.success, `test ${n}: ${r.error}`);
          const out = s.read();
          const next = n === 1 ? 2 : 1;
          const plain = doc({ updated: stampedUpdated(out), current: next, rows: { 3: PENDING, [n]: ['result: pass'] }, sum: [3, 1, 0, 2, 0, 0] });
          const shown = next === 2 ? showing(plain, 2, BLOCK.map((l) => `  ${l.replace(/^ {2}/, '')}`)) : plain;
          assert.equal(out, expecting(shown, 2, EXPECTED_BLOCK).replace(/\n/g, eol), `test ${n}`);
        }
      });

      test(`uat complete-session sees the tests after it (${label})`, () => {
        const { completeUatSession } = lib();
        const rows = { 1: ['result: pass'], 2: ['result: pass'] };
        const done = expecting(doc({ rows, sum: [3, 3, 0, 0, 0, 0] }), 2, EXPECTED_BLOCK).replace(/\n/g, eol);
        const open = expecting(doc({ rows: { ...rows, 3: PENDING }, sum: [3, 2, 0, 1, 0, 0] }), 2, EXPECTED_BLOCK).replace(/\n/g, eol);
        assert.deepEqual([completeUatSession(done).status, completeUatSession(open).status], ['complete', 'partial']);
      });
    }
  }

  test('an issue and a deferral are recorded in their own sections, also when an `expected:` block holds those headings', (t) => {
    const lines = ['expected: |', '  Shows:', '  ## Gaps', '  - none', '  ## Deferred Follow-Ups'];
    const gap = gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope' });
    const s = setup(t, expecting(doc(OPEN), 2, lines));
    assert.ok(record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']).success);
    assert.ok(record(s.dir, [REL, '3', '--result', 'skipped', '--deferred', '--reason', 'Later']).success);
    const out = s.read();
    const deferredAt = out.match(/deferred_at: (\S+)/)[1];
    assert.equal(out, showing(expecting(doc({
      updated: stampedUpdated(out),
      current: 2,
      rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'], 3: ['result: skipped', 'reason: "Deferred follow-up: Later"'] },
      sum: [3, 0, 1, 1, 1, 0],
      gaps: ['## Gaps', '', ...gap],
      tail: ['', '## Deferred Follow-Ups', '', '- test: 3', '  idea: "Later"', `  deferred_at: ${deferredAt}`],
    }), 2, lines), 2, lines.slice(1)));
  });

  test('a file whose section headings are all indented is still read, by the verb and the readers', () => {
    const { recordUatResult, parseCurrentTest, completeUatSession, parseUatItems } = lib();
    const start = doc({ ...OPEN, gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-3', test: 3, reason: 'Old' })] }).replace(/^## /gm, ' ## ');
    assert.equal(completeUatSession(start, { clock: CLOCK }).content, completed(start, 'partial'));
    assert.equal(parseUatItems(start).filter((i) => i.test === 3 && i.result === 'failed').length, 1);
    const out = recordUatResult(start, { test: 1, result: 'pass', phaseNum: '05' }).content;
    assert.equal(parseCurrentTest(out).number, 2);
    assert.equal(auditItem(out, 1), undefined);
  });

  test('of two sections with one name the first is read, also when its heading is indented', () => {
    const { parseUatItems, completeUatSession } = lib();
    const gaps = (n) => gapEntry({ id: `G-05-${n}`, test: n, reason: 'Old' });
    const two = doc({ ...OPEN, gaps: [' ## Gaps', '', ...gaps(3)], tail: ['', '## Notes', '', 'text', '## Gaps', '', ...gaps(2)] });
    assert.deepEqual(parseUatItems(two).filter((i) => i.result === 'failed').map((i) => i.test), [3]);
    const tests = doc(OPEN).replace('\n## Tests\n', '\n ## Tests\n').replace('\n## Gaps\n', '\n## Tests\n\n## Gaps\n');
    assert.equal(completeUatSession(tests, { clock: CLOCK }).content, completed(tests, 'partial'));
  });

  const DONE = { rows: { 1: ['result: pass'], 2: ['result: pass'] }, sum: [3, 3, 0, 0, 0, 0] };
  const indentTests = (content, indent = ' ') => content.replace('\n## Tests\n', `\n${indent}## Tests\n`);
  const noAwaiting = (content) => content.replace('awaiting: user response\n', '');
  for (const [status, fields] of [['complete', DONE], ['partial', OPEN]]) {
    for (const [label, start] of [
      ['an indented `## Tests`', indentTests(doc(fields))],
      ['an indented `## Tests` below a Current Test without `awaiting:`', indentTests(noAwaiting(doc(fields)))],
      ['an indented `## Tests` right below the shown text', indentTests(noAwaiting(doc(fields)).replace(/\n\n## Tests\n/, '\n## Tests\n'))],
      ['an indented heading between Current Test and `## Tests`', doc(fields).replace('\n## Tests\n', '\n # Setup\n\nUse the beta build.\n\n## Tests\n')],
      ['an indented heading in the shown text and an indented `## Tests`', indentTests(showing(doc(fields), 1, ['  Shows:', '  ## Tests']))],
      ['a shown text with an indentation indicator', indentTests(showing(doc(fields), 1, ['    Shows:', '  ## Tests']).replace('expected: |\n', 'expected: |2\n'))],
    ]) {
      for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
        test(`uat complete-session (${status}) replaces only the Current Test of ${label} (${name})`, () => {
          const content = start.replace(/\n/g, eol);
          const r = lib().completeUatSession(content, { clock: CLOCK });
          assert.deepEqual([r.status, r.content], [status, completed(content, status)]);
        });
      }
    }
  }

  test('an indented `# note` below a result ends neither the tests complete-session reads nor the document it keeps', () => {
    const start = doc({ ...OPEN, rows: { 1: ['result: pass', '  # retest on the beta'], 3: PENDING } });
    assert.equal(lib().completeUatSession(start, { clock: CLOCK }).content, completed(start, 'partial'));
  });

  // An empty `expected: |` takes an indented heading below it as its text, so `## Tests` is not found.
  const swallowed = (content) => indentTests(noAwaiting(showing(content, 1, [''])));
  for (const [label, start] of [
    ['a result that only the Current Test section holds', swallowed(doc(DONE))],
    ['a pending result that only the Current Test section holds', swallowed(doc(OPEN))],
    ['a file whose only `## Tests` heading reads as text of another section', swallowed(doc(OPEN)).replace('## Current Test\n', '## Current Test\n\nnumber: 1\n\n## Notes\n')],
  ]) {
    test(`uat complete-session refuses ${label}, and leaves the file as it is`, (t) => {
      const s = setup(t, start);
      const r = runGsdTools(['query', 'uat.complete-session', REL, '--json-errors'], s.dir);
      assert.equal(refusalOf(r), R().WRITE_CHECK_FAILED);
      assert.equal(s.read(), start);
    });
  }

  for (const eol of ['\n', '\r\n']) {
    test(`uat complete-session keeps \`## Tests\` on its own line below an empty Current Test (${eol === '\n' ? 'LF' : 'CRLF'})`, () => {
      const empty = (content) => content.replace(/(## Current Test\n)[^]*?(?=## Tests)/, '$1');
      const start = empty(doc(DONE)).replace(/\n/g, eol);
      const out = lib().completeUatSession(start, { clock: CLOCK }).content;
      const want = empty(doc({ ...DONE, status: 'complete', updated: '2026-05-05T00:00:00.000Z' })).replace('## Current Test\n', '## Current Test\n\n[testing complete]\n');
      assert.equal(out, want.replace(/\n/g, eol));
      assert.equal(lib().completeUatSession(out, { clock: CLOCK, baseline: out }).content, out, 'a second run changes nothing');
    });
  }

  test('an inline `expected:` that starts with `# ` is shown whole, and recording on leaves nothing of it behind', (t) => {
    const text = '# of unread items is shown';
    const s = setup(t, expecting(doc(OPEN), 2, [`expected: ${text}`]));
    assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
    assert.deepEqual(lib().parseCurrentTest(s.read()), { complete: false, number: 2, name: NAMES[2], expected: text });
    const checkpoint = runGsdTools(['uat', 'render-checkpoint', '--file', REL], s.dir);
    assert.ok(checkpoint.success, checkpoint.error);
    assert.equal(JSON.parse(checkpoint.output).test_number, 2);
    assert.ok(record(s.dir, [REL, '2', '--result', 'pass']).success);
    const out = s.read();
    assert.equal(out, expecting(doc({
      updated: stampedUpdated(out), current: 3, rows: { 1: ['result: pass'], 2: ['result: pass'], 3: PENDING }, sum: [3, 2, 0, 1, 0, 0],
    }), 2, [`expected: ${text}`]));
  });

  test('uat complete-session replaces a Current Test whose expected text holds a `# ` line, whole', () => {
    const rows = { 1: ['result: pass'], 2: ['result: pass'] };
    const start = showing(doc({ current: 2, rows, sum: [3, 3, 0, 0, 0, 0] }), 2, ['  Shows:', '  # Report']);
    const out = lib().completeUatSession(start).content;
    assert.equal(out, doc({ status: 'complete', updated: frontmatterOf(out).updated, current: null, rows, sum: [3, 3, 0, 0, 0, 0] }));
  });

  test('a `# ` note indented in `## Summary` is kept, and the counts below it are still counts', (t) => {
    const note = (content) => content.replace('total: 3\n', 'total: 3\n\n  # counted by Ann\n');
    const s = setup(t, note(BASE));
    const r = record(s.dir, [REL, '2', '--result', 'pass']);
    assert.ok(r.success, r.error);
    const out = s.read();
    const summaryOf = (text) => text.slice(text.indexOf('## Summary'), text.indexOf('## Gaps')).split('\n').filter((l) => l !== '');
    assert.deepEqual(summaryOf(out).sort(), ['## Summary', '  # counted by Ann', ...summary(3, 2, 0, 1, 0, 0).filter((l) => /^\w+: \d+$/.test(l))].sort());
  });

  test('the next test is shown as its row reads, whatever text its block holds', () => {
    const { recordUatResult, parseCurrentTest } = lib();
    const line = fc.oneof(
      fc.constantFrom('# Report', '## Tests', '## Gaps', '### 9. Fake', '[testing complete]', 'number: 9', 'name: other', 'awaiting: x', 'result: pass', '', '  deeper', '- item', '#tag'),
      fc.string({ maxLength: 12 }).filter((l) => /^[ -~]*$/.test(l) && !/[`~<>&]|-->/.test(l)).map((l) => l.trimEnd()),
    );
    fc.assert(fc.property(fc.constantFrom('Shows', '# Report', '[testing complete]'), fc.array(line, { maxLength: 5 }), (first, rest) => {
      const lines = [first, ...rest];
      const start = expecting(doc(OPEN), 2, ['expected: |', ...lines.map((l) => (l === '' ? '' : `  ${l}`))]);
      const out = recordUatResult(start, { test: 1, result: 'pass', phaseNum: '05' }).content;
      assert.deepEqual(parseCurrentTest(out), { complete: false, number: 2, name: NAMES[2], expected: lines.map((l) => (l.trim() === '' ? '' : l)).join('\n').trim() });
    }), { numRuns: 200 });
  });

  test('a next test whose name the display sanitizer empties says so, in place of a broken Current Test', () => {
    const { recordUatResult, parseCurrentTest } = lib();
    const start = doc(OPEN).replace(`### 2. ${NAMES[2]}`, '### 2. <|user|>');
    const shown = parseCurrentTest(recordUatResult(start, { test: 1, result: 'pass', phaseNum: '05' }).content);
    assert.deepEqual([shown.number, shown.name, shown.expected], [2, '(this test has no name)', EXPECTED[2]]);
  });

  test('the write check refuses a candidate whose `## Current Test` is not the next pending test', () => {
    const { checkRecordCandidate, recordUatResult } = lib();
    const input = { test: 1, result: 'pass', phaseNum: '05' };
    const refusal = (candidate) => { try { checkRecordCandidate(doc(OPEN), candidate, input); return null; } catch (err) { return err.refusal; } };
    const written = recordUatResult(doc(OPEN), input).content;
    assert.equal(refusal(written), null);
    for (const [label, from, to] of [
      ['number', '\nnumber: 2\n', '\nnumber: 3\n'],
      ['name', `\nname: ${NAMES[2]}\n`, `\nname: ${NAMES[3]}\n`],
      ['expected text', `\n  ${EXPECTED[2]}\n`, '\n  something else\n'],
      ['no number', '\nnumber: 2\n', '\n'],
      ['an empty section', written.slice(written.indexOf('<!-- OVERWRITE'), written.indexOf('## Tests')), '\n'],
    ]) {
      assert.equal(refusal(written.replace(from, to)), R().WRITE_CHECK_FAILED, label);
    }
  });
});

describe('#6390 HTML comments: one masked view of the whole document', () => {
  // The verb finds every comment after the frontmatter once, over the whole document,
  // and locates rows, fields, counts and sections with the comment bytes blanked. It does not
  // mirror the readers: before writing, `phase uat-passed` (readUatForGate) and `audit-uat`
  // (parseUatItemsWithStats) must both read test N as the verb does, and the candidate must read
  // back through them as recorded, every other test unchanged. It refuses an unterminated comment
  // and a comment on a line it rewrites; every other comment is kept byte for byte.
  const EOLS = [['LF', '\n'], ['CRLF', '\r\n']];
  const R = () => lib().UAT_RECORD_REFUSAL;
  const tail = (lines) => lines.join('\n') + '\n';

  for (const [label, start, args, refusal, cause] of [
    ['a comment on the result line\'s own line (opens there)', () => doc({ rows: { 2: ['result: [pending] <!--', 'result: issue', '-->'] } }),
      ['2', '--result', 'pass'], 'MALFORMED_ROW', 'COMMENT'],
    ['a comment closed on the result line', () => doc({ rows: { 2: ['result: [pending] <!-- pass or issue -->'] } }),
      ['2', '--result', 'pass'], 'MALFORMED_ROW', 'COMMENT'],
    ['a comment that opens in a field\'s continuation', () => doc({ rows: { 2: ['result: [pending]', 'reason: |', '  first line <!--', 'result: pass', '-->'] } }),
      ['2', '--result', 'pass'], 'MALFORMED_ROW', 'COMMENT'],
    // Kept refused: `audit-uat` reads the raw row, so the commented-out line is a second `result:` to it.
    ['a commented-out column-0 result in the row', () => doc({ rows: { 2: ['result: [pending]', '<!--', 'result: pass', '-->'] } }),
      ['2', '--result', 'pass'], 'MALFORMED_ROW', 'DUPLICATE_FIELD'],
    ['a comment spanning rows (row 2 opens and closes inside it)', () => doc({ rows: { 1: ['result: [pending]', '<!-- old notes:'], 2: ['result: [pending]', '-->'] } }),
      ['2', '--result', 'pass'], 'UNKNOWN_TEST'],
    ['an opener before `## Tests` closed inside row 1', () => doc({ rows: { 1: ['-->', 'result: [pending]'] } }).replace('\n## Tests\n', '\n<!-- draft\n## Tests\n'),
      ['1', '--result', 'pass'], 'MISSING_TESTS_SECTION'],
    ['an unterminated comment and no Summary', () => tail([...head(), ...currentTest(1), '## Tests', '', ...row(1, PENDING), ...row(2, PENDING), ...row(3, ['result: [pending]', '<!-- note'])]),
      ['3', '--result', 'pass'], 'UNTERMINATED_COMMENT'],
    ['an unterminated comment and no Gaps', () => tail([...head(), ...currentTest(1), '## Tests', '', ...row(1, PENDING), ...row(2, PENDING), ...row(3, ROW3), ...summary(3, 1, 0, 2, 0), '<!-- note']),
      ['1', '--result', 'issue', '--reason', 'Nope'], 'UNTERMINATED_COMMENT'],
    ['a Summary count line with a comment on it', () => doc().replace('\npassed: 1\n', '\npassed: 1 <!-- by hand -->\n'),
      ['1', '--result', 'pass'], 'MALFORMED_SECTION', 'COMMENT'],
    // audit-uat reads the raw text, so a heading hidden in a comment ends the row for it.
    ['a row heading hidden in a comment inside the row', () => doc({ rows: { 1: ['<!--', '### 99. Hidden', '-->', 'result: [pending]'] } }),
      ['1', '--result', 'blocked', '--blocked-by', 'server'], 'MALFORMED_ROW', 'READERS_DISAGREE'],
    // Kept refused: in the raw text row 2's commented-out `result:` line is a second one in row 1's span.
    ['a row commented out across rows, recording the row the comment opens in', () => doc({ rows: { 1: ['result: [pending]', '<!--'], 2: ['result: [pending]', '-->'] } }),
      ['1', '--result', 'pass'], 'MALFORMED_ROW', 'DUPLICATE_FIELD'],
    // Refused on the candidate: the raw text reads a second `total:` line in `## Summary`.
    ['a commented-out Summary count line', () => doc().replace('\nskipped: 0\n', '\nskipped: 0\n<!--\ntotal: 9\n-->\n'),
      ['1', '--result', 'pass'], 'WRITE_CHECK_FAILED'],
    // Cases where the verb's reading and a real reader's disagree.
    ['a result line the gate\'s comment stripping exposes (`<!-- x -->result: pass`)', () => doc({ rows: { 1: ['<!-- x -->result: pass', 'result: [pending]'] } }),
      ['1', '--result', 'issue', '--reason', 'Nope'], 'MALFORMED_ROW', 'DUPLICATE_FIELD'],
    ['a second result line in upper case (`RESULT: pass`)', () => doc({ rows: { 1: ['result: [pending]', 'RESULT: pass'] } }),
      ['1', '--result', 'issue', '--reason', 'Nope'], 'MALFORMED_ROW', 'DUPLICATE_FIELD'],
    ['an indented fence opened on the reason field\'s continuation (the rewrite would leave its closer open)', () => doc({ rows: { 1: ['result: [pending]', 'reason: |', '  ```', 'notes: x', '  ```'] } }),
      ['1', '--result', 'pass'], 'WRITE_CHECK_FAILED'],
    ['a row heading with no name (`### 1.`), which the gate does not read as a test', () => doc().replace(`### 1. ${NAMES[1]}`, '### 1.'),
      ['1', '--result', 'pass'], 'MALFORMED_ROW', 'READERS_DISAGREE'],
    ['a lone carriage return in a row (`expected: ok\\rresult: pass`)', () => doc({ rows: { 1: PENDING } }).replace(`expected: ${EXPECTED[1]}`, 'expected: ok\rresult: pass'),
      ['1', '--result', 'issue', '--reason', 'Nope'], 'MALFORMED_SECTION', 'LINE_SEPARATOR'],
    ['a U+2028 separator in a row', () => doc().replace(`expected: ${EXPECTED[1]}`, 'expected: ok\u2028reason: Deferred follow-up: fake'),
      ['1', '--result', 'skipped', '--reason', 'Later'], 'MALFORMED_SECTION', 'LINE_SEPARATOR'],
    ['a commented-out heading before the Summary counts (`<!--\\n## Notes\\n-->`)', () => doc().replace('## Summary\n\n', '## Summary\n\n<!--\n## Notes\n-->\n'),
      ['1', '--result', 'pass'], 'WRITE_CHECK_FAILED'],
    // Cases only one of the readers shows.
    ['a commented-out `## Gaps` resolving test 1 before the real sections (audit-uat would list no issue)', () => doc().replace('\n## Tests\n', '\n<!--\n## Gaps\n\n- test: 1\n  status: resolved\n-->\n\n## Tests\n'),
      ['1', '--result', 'issue', '--reason', 'Nope'], 'WRITE_CHECK_FAILED'],
    ['a commented-out `## Tests` before the real one (uat complete-session reads that one)', () => doc().replace('\n## Tests\n', '\n<!--\n## Tests\n-->\n\n## Tests\n'),
      ['1', '--result', 'blocked', '--blocked-by', 'server'], 'MALFORMED_ROW', 'READERS_DISAGREE'],
    // The last row's trailing comment is part of the row's span (validated against the document, not the trimmed view).
    ['a comment closing the last row\'s result line at the end of the file', () => doc({ rows: { 3: ['result: [pending] <!-- note -->'] }, sum: [3, 0, 0, 3, 0], gaps: [] }).replace(/\n## Summary[\s\S]*$/, '\n'),
      ['3', '--result', 'pass'], 'MALFORMED_ROW', 'COMMENT'],
    ['a comment closing the last row\'s result line before `## Summary`', () => doc({ rows: { 3: ['result: [pending] <!-- note -->'] }, sum: [3, 0, 0, 3, 0] }),
      ['3', '--result', 'pass'], 'MALFORMED_ROW', 'COMMENT'],
  ]) {
    for (const [name, eol] of EOLS) {
      test(`${label} (${name}) is refused and the file is unchanged`, (t) => {
        const content = start().replace(/\n/g, eol);
        const s = setup(t, content);
        const r = record(s.dir, [REL, ...args]);
        assert.equal(refusalOf(r), R()[refusal]);
        assertCause(r, cause);
        assert.equal(s.read(), content);
      });
    }
  }

  // Test n as each real reader reads it: `phase uat-passed` (readUatForGate) and `audit-uat` (parseUatItemsWithStats).
  const readers = (content, keep) => ({
    gate: predicate().readUatForGate(content).items.filter((i) => keep(i.test)).map((i) => [i.test, i.name, i.result, i.reason, i.deferred]),
    audit: lib().parseUatItemsWithStats(content).rows.filter((r) => keep(r.test)).map((r) => [r.test, r.name, r.result]),
  });
  // Both readers read test n as `result`, and every other test as in `before`.
  const assertReadersAgree = (before, out, n, result) => {
    const now = readers(out, (t) => t === n);
    assert.deepEqual(now.gate.map((i) => i[2]), [result]);
    assert.deepEqual(now.audit.map((r) => r[2]), [result]);
    assert.deepEqual(readers(out, (t) => t !== n), readers(before, (t) => t !== n));
  };

  // The raw and the masked text differ here, but the real readers read them alike, so the write goes
  // ahead and the readers are asserted directly.
  for (const [label, start, args, n, result] of [
    ['a heading below level 3 inside the row, after its fields', () => doc({ rows: { 1: ['result: [pending]', '#### Notes', 'free text'] } }),
      ['1', '--result', 'pass'], 1, 'pass'],
    ['a row commented out across rows, recording another row', () => doc({ rows: { 1: ['result: [pending]', '<!--'], 2: ['result: [pending]', '-->'], 3: PENDING } }),
      ['3', '--result', 'pass'], 3, 'pass'],
    ['a commented-out gap entry for the test', () => doc({ gaps: ['## Gaps', '', '<!--', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'old' }), '-->'] }),
      ['1', '--result', 'issue', '--reason', 'Nope'], 1, 'issue'],
  ]) {
    for (const [name, eol] of EOLS) {
      test(`${label} (${name}) is written and both readers read it as recorded`, (t) => {
        const content = start().replace(/\n/g, eol);
        const s = setup(t, content);
        const r = record(s.dir, [REL, ...args]);
        assert.ok(r.success, r.error);
        assertReadersAgree(content, s.read(), n, result);
      });
    }
  }

  for (const [name, eol] of EOLS) {
    // An upper-case `REASON:` is the deferral's reason line; replacing it removes the entry.
    test(`replacing a deferral whose reason key is upper case removes its Deferred Follow-Ups entry (${name})`, (t) => {
      const input = doc({
        rows: { 1: ['result: skipped', 'REASON: "Deferred follow-up: old"'] }, sum: [3, 1, 0, 1, 1],
        tail: ['', '## Deferred Follow-Ups', '', '- test: 1', '  idea: "old"', '  deferred_at: 2026-11-01'],
      }).replace(/\n/g, eol);
      const s = setup(t, input);
      const r = record(s.dir, [REL, '1', '--result', 'pass', '--replace']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, doc({
        updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0], tail: ['', '## Deferred Follow-Ups', ''],
      }).replace(/\n/g, eol));
      assertReadersAgree(input, out, 1, 'pass');
    });

    test(`an inline comment on a line the verb does not own is kept (${name})`, (t) => {
      const NOTE = 'note: <!-- result: example -->';
      const input = doc({ rows: { 2: [NOTE, 'result: [pending]'] } }).replace(/\n/g, eol);
      const s = setup(t, input);
      const r = record(s.dir, [REL, '2', '--result', 'pass']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assertReadersAgree(input, out, 2, 'pass');
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 1, rows: { 2: [NOTE, 'result: pass'] }, sum: [3, 2, 0, 1, 0, 0] })
        .replace(/\n/g, eol));
      // The readers agree with the masked view on the written row.
      assert.equal(uatPassedCheck(s.phaseDir, 2).passing, true);
      assert.equal(auditItem(out, 2), undefined);
    });

    // The across-rows case is refused above: audit-uat still reads the hidden row, so the views disagree.

    test(`a comment line after the last row is kept (${name})`, (t) => {
      const NOTE = '<!-- end of the scripted tests -->';
      const input = doc({ rows: { 3: [...PENDING, NOTE] }, sum: [3, 0, 0, 3, 0] }).replace(/\n/g, eol);
      const s = setup(t, input);
      const r = record(s.dir, [REL, '3', '--result', 'pass']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assertReadersAgree(input, out, 3, 'pass');
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 1, rows: { 3: ['result: pass', NOTE] }, sum: [3, 1, 0, 2, 0, 0] })
        .replace(/\n/g, eol));
    });

    for (const [reason, written] of [
      ['literal <!-- here', 'literal &lt;!-- here'],
      ['arrow --> there', 'arrow --&gt; there'],
      ['a <!-- x --> b', 'a &lt;!-- x --&gt; b'],
    ]) {
      test(`a reason holding ${JSON.stringify(reason)} is written with the delimiters escaped (${name})`, (t) => {
        const s = setup(t, BASE.replace(/\n/g, eol));
        const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', reason]);
        assert.ok(r.success, r.error);
        const out = s.read();
        assertReadersAgree(BASE.replace(/\n/g, eol), out, 1, 'issue');
        assert.equal(out, doc({
          updated: frontmatterOf(out).updated, current: 2,
          rows: { 1: ['result: issue', `reported: "${written}"`, 'severity: major'] },
          sum: [3, 1, 1, 1, 0, 0],
          gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: written })],
        }).replace(/\n/g, eol));
        // The generated sections are outside any comment: every reader still sees them.
        assert.equal(auditItem(out, 1).result, 'issue');
        assert.equal(uatPassedCheck(s.phaseDir, 1).passing, false);
        const next = record(s.dir, [REL, '2', '--result', 'pass']);
        assert.ok(next.success, next.error);
      });
    }

    test(`a deferral holding comment delimiters is escaped in the row and the entry (${name})`, (t) => {
      const s = setup(t, BASE.replace(/\n/g, eol));
      const r = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason', 'later <!-- maybe -->']);
      assert.ok(r.success, r.error);
      const out = s.read();
      assertReadersAgree(BASE.replace(/\n/g, eol), out, 1, 'skipped');
      assert.deepEqual(readers(out, (n) => n === 1).gate[0].slice(3), ['"Deferred follow-up: later &lt;!-- maybe --&gt;"', true]);
      assert.equal(out, doc({
        updated: stampedUpdated(out), current: 2, rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: later &lt;!-- maybe --&gt;"'] },
        sum: [3, 1, 0, 1, 1, 0], tail: deferredTail(1, 'later &lt;!-- maybe --&gt;', out.trimEnd().slice(-10)),
      }).replace(/\n/g, eol));
      assert.equal(uatPassedCheck(s.phaseDir, 1).deferred, true);
    });
  }

  test('a comment that touches no owned field is kept byte for byte', (t) => {
    const NOTE = '<!-- tester: use a fresh account -->';
    const s = setup(t, doc({ rows: { 2: [NOTE, 'result: [pending]'] } }));
    const r = record(s.dir, [REL, '2', '--result', 'issue', '--reason', 'Nope']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assertReadersAgree(doc({ rows: { 2: [NOTE, 'result: [pending]'] } }), out, 2, 'issue');
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 1,
      rows: { 2: [NOTE, 'result: issue', 'reported: "Nope"', 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-2', test: 2, reason: 'Nope' })],
    }));
  });

  test('a commented `result: [pending]` in another row is not the next test', (t) => {
    const ROW1 = ['result: pass', '<!--', 'result: [pending]', '-->'];
    const s = setup(t, doc({ current: 2, rows: { 1: ROW1, 3: PENDING }, sum: [3, 1, 0, 2, 0] }));
    const r = record(s.dir, [REL, '2', '--result', 'pass']);
    assert.ok(r.success, r.error);
    assert.deepEqual(r.json.next_test, { number: 3, name: NAMES[3] });
    const out = s.read();
    assertReadersAgree(doc({ current: 2, rows: { 1: ROW1, 3: PENDING }, sum: [3, 1, 0, 2, 0] }), out, 2, 'pass');
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 3,
      rows: { 1: ROW1, 2: ['result: pass'], 3: PENDING },
      sum: [3, 2, 0, 1, 0, 0],
    }));
  });

  test('every comment in `## Current Test` is kept, above the fields the verb writes', (t) => {
    const TEMPLATE = '<!-- OVERWRITE each test - shows where we are -->';
    const NOTE = '<!-- tester: Ann -->';
    const s = setup(t, BASE.replace('awaiting: user response\n', `awaiting: user response\n${NOTE}\n`));
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] })
      .replace(`${TEMPLATE}\n`, `${TEMPLATE}\n${NOTE}\n`));
  });

  for (const quoting of ['G-05-1', '"G-05-1"', "'G-05-1'"]) {
    test(`a gap id named in a comment (gap_id: ${quoting}) is not reused`, (t) => {
      const NOTE = `<!-- withdrawn: gap_id: ${quoting} -->`;
      const s = setup(t, doc({ gaps: ['## Gaps', '', NOTE, '[none yet]'] }));
      const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason', 'Nope']);
      assert.ok(r.success, r.error);
      assert.equal(r.json.gap_id, 'G-05-1-r2');
      const out = s.read();
      assert.equal(out, doc({
        updated: frontmatterOf(out).updated, current: 2,
        rows: { 1: ['result: issue', 'reported: "Nope"', 'severity: major'] },
        sum: [3, 1, 1, 1, 0, 0],
        gaps: ['## Gaps', '', NOTE, ...gapEntry({ id: 'G-05-1-r2', test: 1, reason: 'Nope' })],
      }));
    });
  }

  test('the write is checked against the real readers: a candidate that does not read back as recorded is refused', () => {
    // The check takes the recorded input: what test 1 must read back as.
    const { checkRecordCandidate, recordUatResult, UAT_RECORD_REFUSAL } = lib();
    const refusal = (fn) => { try { fn(); return null; } catch (err) { return err.refusal; } };
    const input = { test: 1, result: 'pass', phaseNum: '05' };
    const written = recordUatResult(BASE, input).content;
    assert.equal(refusal(() => checkRecordCandidate(BASE, written, input)), null);
    for (const candidate of [
      `${written}<!-- left open\n`, // (d) an unterminated comment
      written.replace('### 3. Token refresh', '### 4. Token refresh'), // (b) another test reads differently
      written.replace('\n## Gaps', '\n<!--\n### 9. Hidden\nresult: pass\n-->\n## Gaps'), // (b) audit-uat reads a new row
      written.replace('\nresult: pass\n', '\nresult: issue\n'), // (a) test 1 reads another result
      written.replace('\npassed: 2\n', '\npassed: 3\n'), // (c) the counts disagree with the gate
      written.replace('\n## Gaps', '\n## Summary\n\n## Gaps'), // (e) a repeated section
      written.replace(`expected: ${EXPECTED[3]}`, 'expected: changed'), // (b) another row's bytes
      `${written}\n## Deferred Follow-Ups\n\n- test: 1\n  idea: "stray"\n  deferred_at: 2026-11-01\n`, // (a) a follow-up for a pass
    ]) {
      assert.equal(refusal(() => checkRecordCandidate(BASE, candidate, input)), UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED, candidate);
    }
    // Only whole trailing blank lines are ignored; the last content line keeps its bytes.
    const spaced = doc({ rows: { 2: ['result: [pending]', 'notes: keep  '] } });
    const spacedOut = recordUatResult(spaced, input).content;
    assert.equal(refusal(() => checkRecordCandidate(spaced, spacedOut, input)), null);
    assert.equal(refusal(() => checkRecordCandidate(spaced, spacedOut.replace('notes: keep  \n', 'notes: keep\n'), input)), UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED);
    // A deferral needs exactly its own entry, with the recorded idea.
    const later = { test: 1, result: 'skipped', deferred: true, reason: 'later', phaseNum: '05' };
    const deferredDoc = recordUatResult(BASE, later).content;
    assert.equal(refusal(() => checkRecordCandidate(BASE, deferredDoc, later)), null);
    for (const candidate of [deferredDoc.replace('  idea: "later"', '  idea: "sooner"'), deferredDoc.replace(/\n- test: 1\n[\s\S]*$/, '\n')]) {
      assert.equal(refusal(() => checkRecordCandidate(BASE, candidate, later)), UAT_RECORD_REFUSAL.WRITE_CHECK_FAILED, candidate);
    }
  });

  test('one result among 2,000 rows parses its sections a fixed number of times, never once per row', () => {
    // audit-uat used to read the Gaps resolutions once per issue row, one section parse per row, and
    // the verb parsed the input twice. The section parser is counted through a fresh load of the
    // module, so the count is the same for 50 rows and 2,000 rows; the result is asserted so an early
    // return cannot pass.
    const sectionizer = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
    const uatPath = require.resolve('../gsd-core/bin/lib/uat.cjs');
    function sectionParses(n) {
      const lines = [...head(), '## Tests', ''];
      for (let i = 1; i < n; i += 1) lines.push(`### ${i}. T${i}`, `expected: e${i}`, 'result: issue', 'reported: "x"', 'severity: major', '');
      lines.push(`### ${n}. T${n}`, `expected: e${n}`, 'result: [pending]', '', ...summary(n, 0, n - 1, 1, 0, 0), '## Gaps', '');
      for (let i = 1; i < n; i += 1) lines.push(`- gap_id: G-05-${i}`, '  status: failed', `  test: ${i}`);
      const original = sectionizer.collectSection;
      const cached = require.cache[uatPath];
      let calls = 0;
      sectionizer.collectSection = (...args) => { calls += 1; return original(...args); };
      delete require.cache[uatPath];
      try {
        const out = require(uatPath).recordUatResult(lines.join('\n') + '\n', { test: n, result: 'pass', phaseNum: '05' });
        assert.deepEqual(out.summary, { total: n, passed: 1, issues: n - 1, pending: 0, skipped: 0, blocked: 0 });
      } finally {
        sectionizer.collectSection = original;
        if (cached) require.cache[uatPath] = cached; else delete require.cache[uatPath];
      }
      return calls;
    }
    const small = sectionParses(50);
    assert.ok(small > 0, 'the counter must see the section parses');
    assert.equal(sectionParses(2000), small, 'the section parses must not grow with the number of rows');
  });
});

// ─── The reply as a data file ───────────────────────────────────────────────

describe('#6390 --reason-file carries the reply as data', () => {
  const MAX_REPLY_BYTES = 64 * 1024; // far more than a reply, small enough to read whole
  const REPLY = 'it broke\nGSD_REASON\n$(touch pwned) `id` "q" \\ end\n';
  // Line breaks flattened to one space, `\` and `"` escaped, the trailing line breaks dropped.
  const SERIALIZED = '"it broke GSD_REASON $(touch pwned) `id` \\"q\\" \\\\ end"';

  function replyFile(s, text) {
    const file = path.join(s.dir, 'reply.txt');
    fs.writeFileSync(file, text);
    return file;
  }

  test('a reply with a heredoc-terminator line and shell syntax is recorded as text', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason-file', replyFile(s, REPLY)]);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: issue', `reported: ${SERIALIZED}`, 'severity: major'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: '' }).map((l) =>
        l.startsWith('  reason: ') ? `  reason: "User reported: ${SERIALIZED.slice(1)}` : l)],
    }));
    assert.equal(fs.existsSync(path.join(s.dir, 'pwned')), false);
  });

  test('a deferral from a file keeps the prefix and passes phase uat-passed', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason-file', replyFile(s, 'next version\n')]);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: stampedUpdated(out), current: 2, rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: next version"'] },
      sum: [3, 1, 0, 1, 1, 0], tail: deferredTail(1, 'next version', stampedDeferredAt(out)),
    }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).deferred, true);
  });

  /** BASE with test 1 recorded as an issue whose reply is `text`. */
  const issueDoc = (out, text) => doc({
    updated: stampedUpdated(out), current: 2, rows: { 1: ['result: issue', `reported: "${text}"`, 'severity: major'] },
    sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: text })],
  });

  for (const [label, bytes, reason] of [
    ['every trailing line break is dropped, LF or CRLF', 'it broke\n\n\r\n', 'it broke'],
    ['a UTF-8 byte order mark is dropped', '\uFEFFit broke\n', 'it broke'],
  ]) {
    test(label, (t) => {
      const s = setup(t, BASE);
      const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason-file', replyFile(s, bytes)]);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, issueDoc(out, reason));
    });
  }

  for (const bytes of [MAX_REPLY_BYTES - 1, MAX_REPLY_BYTES]) {
    test(`a reply file of ${bytes} bytes is recorded whole`, (t) => {
      const s = setup(t, BASE);
      const text = 'x'.repeat(bytes);
      const r = record(s.dir, [REL, '1', '--result', 'issue', '--reason-file', replyFile(s, text)]);
      assert.ok(r.success, r.error);
      const out = s.read();
      assert.equal(out, issueDoc(out, text));
    });
  }

  for (const [label, args, cause] of [
    ['both --reason and --reason-file', (f) => ['--reason', 'x', '--reason-file', f]],
    ['a missing reply file', () => ['--reason-file', 'no-such-reply.txt'], 'REASON_FILE_NOT_FOUND'],
    ['an empty reply file', (f, s) => ['--reason-file', replyFile(s, '\n  \n')], 'REASON_FILE_EMPTY'],
    ['a valueless --reason-file', () => ['--reason-file'], 'MISSING_VALUE'],
    ['a directory', (f, s) => ['--reason-file', s.phaseDir], 'REASON_FILE_NOT_REGULAR'],
    [`a reply file of ${MAX_REPLY_BYTES + 1} bytes`, (f, s) => ['--reason-file', replyFile(s, 'x'.repeat(MAX_REPLY_BYTES + 1))], 'REASON_FILE_TOO_LARGE'],
    ['bytes that are not UTF-8', (f, s) => ['--reason-file', replyFile(s, Buffer.from([0x69, 0x74, 0xff, 0x0a]))], 'REASON_FILE_NOT_TEXT'],
    ['UTF-16 text', (f, s) => ['--reason-file', replyFile(s, Buffer.from('\uFEFFit broke', 'utf16le'))], 'REASON_FILE_NOT_TEXT'],
    ['a NUL byte', (f, s) => ['--reason-file', replyFile(s, 'it\0broke')], 'REASON_FILE_NOT_TEXT'],
    // Windows answers ENOENT for a path below a file, which reads as a missing file.
    ...(process.platform === 'win32' ? [] : [['a path that cannot be opened', (f) => ['--reason-file', path.join(f, 'below-a-file')], 'REASON_FILE_UNREADABLE']]),
  ]) {
    test(`${label} is refused`, (t) => {
      const s = setup(t, BASE);
      const f = replyFile(s, 'text');
      const r = record(s.dir, [REL, '1', '--result', 'issue', ...args(f, s)]);
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.INVALID_FLAGS);
      assertCause(r, cause);
      assert.equal(s.read(), BASE);
    });
  }
});

describe('#6390 the = form carries text that starts with --', () => {
  test('--reason=<text> records a reply that starts with --, in the row and the gap', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result=issue', '--reason=--verbose prints nothing', '--severity=minor']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: frontmatterOf(out).updated, current: 2,
      rows: { 1: ['result: issue', 'reported: "--verbose prints nothing"', 'severity: minor'] },
      sum: [3, 1, 1, 1, 0, 0],
      gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: '--verbose prints nothing', severity: 'minor' })],
    }));
  });

  test('a deferral in the = form keeps everything after the first =', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'skipped', '--deferred', '--reason=--later: a=b']);
    assert.ok(r.success, r.error);
    const out = s.read();
    assert.equal(out, doc({
      updated: stampedUpdated(out), current: 2, rows: { 1: ['result: skipped', 'reason: "Deferred follow-up: --later: a=b"'] },
      sum: [3, 1, 0, 1, 1, 0], tail: deferredTail(1, '--later: a=b', stampedDeferredAt(out)),
    }));
    assert.equal(uatPassedCheck(s.phaseDir, 1).deferred, true, 'phase uat-passed reads it as a deferral');
  });

  test('a blocked reason of --commit in the = form is text: nothing is committed', (t) => {
    const s = setup(t, BASE);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--blocked-by=server', '--reason=--commit']);
    assert.ok(r.success, r.error);
    assert.equal('committed' in r.json, false);
    const out = s.read();
    assert.equal(out, doc({ updated: stampedUpdated(out), current: 2, rows: { 1: ['result: blocked', 'blocked_by: server', 'reason: "--commit"'] }, sum: [3, 1, 0, 1, 0, 1] }));
  });
});

// ─── Atomic write ───────────────────────────────────────────────────────────

describe('#6390 the write is atomic', () => {
  // EBUSY is retried and stays; EXDEV is the error for which the shared writer would, unless told
  // to publish by rename only, write the file in place.
  for (const code of ['EBUSY', 'EXDEV']) {
    test(`a rename that fails with ${code} leaves the original file and no temp file`, (t) => {
      const s = setup(t, BASE);
      const rename = fs.renameSync;
      const m = t.mock.method(fs, 'renameSync', (from, to) => {
        if (path.basename(to) === '05-UAT.md') throw Object.assign(new Error(code), { code });
        return rename(from, to);
      });
      const r = record(s.dir, [REL, '1', '--result', 'pass']);
      assert.ok(m.mock.callCount() > 0, 'the write renames a temp file');
      assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.WRITE_FAILED);
      assert.equal(s.read(), BASE);
      assert.deepEqual(fs.readdirSync(s.phaseDir), ['05-UAT.md']);
    });
  }

  // Under umask 022 a mode given to open(2) loses the group and other write bits of 664 and 666.
  for (const mode of [0o600, 0o664, 0o666]) {
    test(`the rewritten file keeps mode ${mode.toString(8)} under umask 022`, (t) => {
      const s = setup(t, BASE);
      fs.chmodSync(s.file, mode);
      const umask = process.umask(0o022);
      t.after(() => process.umask(umask));
      assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
      assert.notEqual(s.read(), BASE);
      if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o777, mode);
    });
  }

  test('a read-only file is not replaced', { skip: process.getuid?.() === 0 && 'root writes read-only files' }, (t) => {
    const s = setup(t, BASE);
    fs.chmodSync(s.file, 0o444);
    assert.equal(refusalOf(record(s.dir, [REL, '1', '--result', 'pass'])), lib().UAT_RECORD_REFUSAL.WRITE_FAILED);
    assert.equal(s.read(), BASE);
    assert.deepEqual(fs.readdirSync(s.phaseDir), ['05-UAT.md']);
  });

  test('runs of blank lines, trailing spaces and a missing final newline are written as they were', (t) => {
    const loose = (text) => text.replace('source: automated\n', 'source: automated  \n\n\n\n').replace(/\n$/, '');
    const s = setup(t, loose(BASE));
    assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
    const out = s.read();
    assert.equal(out, loose(doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: pass'] }, sum: [3, 2, 0, 1, 0, 0] })));
  });

  test('a symlinked UAT file stays a link and its target is rewritten', (t) => {
    const s = setup(t, BASE);
    const target = path.join(s.dir, '.planning', 'shared-UAT.md');
    fs.renameSync(s.file, target);
    try {
      fs.symlinkSync(target, s.file, 'file');
    } catch (err) {
      if (err.code === 'EPERM') return t.skip('creating a symlink needs a privilege here');
      throw err;
    }
    assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
    assert.equal(fs.lstatSync(s.file).isSymbolicLink(), true);
    assert.notEqual(fs.readFileSync(target, 'utf-8'), BASE);
    assert.deepEqual(fs.readdirSync(s.phaseDir), ['05-UAT.md']);
  });
});

// ─── --commit ───────────────────────────────────────────────────────────────

describe('#6390 --commit', () => {
  function git(dir, args) {
    const r = runGit(args, { cwd: dir });
    requireExited(r, `git ${args.join(' ')}`);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  }
  function seed(t, config) {
    const s = setup(t, BASE, { git: true });
    if (config) fs.writeFileSync(path.join(s.dir, '.planning', 'config.json'), JSON.stringify(config));
    git(s.dir, ['add', '-A']);
    git(s.dir, ['commit', '-q', '-m', 'seed']);
    return s;
  }

  test('commits only the UAT file with the default message', (t) => {
    const s = seed(t);
    fs.writeFileSync(path.join(s.dir, 'other.txt'), 'staged elsewhere');
    git(s.dir, ['add', 'other.txt']);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.committed, true);
    assert.equal(git(s.dir, ['log', '-1', '--format=%s']), 'test(05): record UAT test 1');
    assert.equal(git(s.dir, ['show', '--name-only', '--format=', 'HEAD']), REL);
    assert.equal(git(s.dir, ['diff', '--cached', '--name-only']), 'other.txt', 'the other staged file stays staged');
  });

  test('--message overrides the default', (t) => {
    const s = seed(t);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit', '--message', 'test(05): custom']);
    assert.ok(r.success, r.error);
    assert.equal(git(s.dir, ['log', '-1', '--format=%s']), 'test(05): custom');
  });

  test('commit_docs:false writes the file and reports the skip', (t) => {
    const s = seed(t, { commit_docs: false });
    const headBefore = git(s.dir, ['rev-parse', 'HEAD']);
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.equal(r.json.changed, true);
    assert.equal(r.json.committed, false);
    assert.equal(r.json.reason, 'skipped_commit_docs_false');
    assert.equal(git(s.dir, ['rev-parse', 'HEAD']), headBefore);
  });

  for (const [label, config, reason] of [
    ['a committed file has nothing to commit', undefined, 'nothing_to_commit'],
    ['commit_docs:false skips it', { commit_docs: false }, 'skipped_commit_docs_false'],
  ]) {
    test(`a repeated result with --commit attempts the commit and reports its reason: ${label}`, (t) => {
      const s = seed(t, config);
      const headBefore = git(s.dir, ['rev-parse', 'HEAD']);
      const r = record(s.dir, [REL, '3', '--result', 'pass', '--commit']);
      assert.ok(r.success, r.error);
      assert.deepEqual([r.json.changed, r.json.committed, r.json.reason], [false, false, reason]);
      assert.equal(git(s.dir, ['rev-parse', 'HEAD']), headBefore);
      assert.equal(s.read(), BASE);
    });
  }

  test('a repeated result with --commit commits what an earlier run wrote and left uncommitted', (t) => {
    const s = seed(t);
    assert.ok(record(s.dir, [REL, '1', '--result', 'pass']).success);
    const written = s.read();
    const r = record(s.dir, [REL, '1', '--result', 'pass', '--commit']);
    assert.ok(r.success, r.error);
    assert.deepEqual([r.json.changed, r.json.committed, 'reason' in r.json], [false, true, false]);
    assert.equal(s.read(), written);
    assert.equal(git(s.dir, ['log', '-1', '--format=%s']), 'test(05): record UAT test 1');
    assert.equal(git(s.dir, ['show', '--name-only', '--format=', 'HEAD']), REL);
    assert.equal(git(s.dir, ['status', '--porcelain']), '');
  });

  test('a --reason with no value before --commit is refused: nothing written, nothing committed', (t) => {
    const s = seed(t);
    const headBefore = git(s.dir, ['rev-parse', 'HEAD']);
    const r = record(s.dir, [REL, '1', '--result', 'blocked', '--blocked-by', 'server', '--reason', '--commit']);
    assert.equal(refusalOf(r), lib().UAT_RECORD_REFUSAL.INVALID_FLAGS);
    assertCause(r, 'MISSING_VALUE');
    assert.equal(s.read(), BASE);
    assert.equal(git(s.dir, ['rev-parse', 'HEAD']), headBefore);
  });

  test('without --commit the JSON carries no commit fields', (t) => {
    const s = seed(t);
    const r = record(s.dir, [REL, '1', '--result', 'pass']);
    assert.equal('committed' in r.json, false);
  });
});

// ─── verify-work prompt contract (#6390) ────────────────────────────────────

describe('#6390 verify-work records each result through the verb', () => {
  const ROOT = path.join(__dirname, '..');
  // The workflow text is the deployed contract (source-text-is-the-product).
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8').replace(/\r\n/g, '\n');
  const verifyWork = read('gsd-core/workflows/verify-work.md');
  const elaboration = read('gsd-core/workflows/verify-work/detail/elaboration.md');
  function step(name) {
    const start = verifyWork.indexOf(`<step name="${name}">`);
    assert.ok(start !== -1, `verify-work.md has <step name="${name}">`);
    return verifyWork.slice(start, verifyWork.indexOf('</step>', start));
  }
  function tag(name) {
    const start = verifyWork.indexOf(`<${name}>`);
    assert.ok(start !== -1, `verify-work.md has <${name}>`);
    return verifyWork.slice(start, verifyWork.indexOf(`</${name}>`, start));
  }

  /** The backticked or `|`-separated values of `text`, sorted. */
  const listed = (text) => (text.match(/[a-z]+(?:-[a-z]+)*/g) || []).sort();
  const ticked = (text) => [...new Set([...text.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]))].sort();
  const lineOf = (text, start) => {
    const line = text.split('\n').find((l) => l.startsWith(start));
    assert.ok(line, `a line starting with ${start}`);
    return line;
  };

  test('verify-work, the UAT template and the CLI reference list the verb\'s blocked-by tags and severities', () => {
    const { BLOCKED_BY_TAGS, SEVERITIES } = lib();
    const [tags, severities] = [[...BLOCKED_BY_TAGS].sort(), [...SEVERITIES].sort()];
    const block = step('process_response');
    const template = read('gsd-core/templates/UAT.md');
    const cli = read('docs/CLI-TOOLS.md');
    const after = (line, from) => line.slice(line.indexOf(from) + from.length);
    assert.deepEqual(ticked(after(lineOf(block, '- **Blocked**'), 'Tag: ')).filter((v) => v !== 'blocked'), tags);
    assert.deepEqual(listed(after(lineOf(template, 'blocked_by: server'), 'blocked_by: ')), tags);
    assert.deepEqual(ticked(after(lineOf(cli, '| `blocked` | `result: blocked`'), '`--blocked-by`: ')), tags);
    assert.deepEqual([...after(lineOf(block, '- **Anything else**'), 'Severity: ').matchAll(/→ `([a-z]+)`/g)].map((m) => m[1]).filter((v, i, all) => all.indexOf(v) === i).sort(), severities);
    assert.deepEqual(listed(after(lineOf(template, '  severity: blocker |'), 'severity: ')), severities);
    assert.deepEqual(ticked(after(lineOf(cli, '| `issue` | `result: issue`'), '`--severity`: ')), severities);
  });

  test('every blocked-by tag and severity is recorded, and the readers read it back', () => {
    const { BLOCKED_BY_TAGS, SEVERITIES, recordUatResult } = lib();
    assert.ok(Object.isFrozen(BLOCKED_BY_TAGS) && Object.isFrozen(SEVERITIES));
    for (const blockedBy of BLOCKED_BY_TAGS) {
      const out = recordUatResult(BASE, { test: 1, result: 'blocked', blockedBy, reason: 'waits', phaseNum: '05' }).content;
      assert.equal(out, doc({ updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: blocked', `blocked_by: ${blockedBy}`, 'reason: "waits"'] }, sum: [3, 1, 0, 1, 0, 1] }));
      assert.equal(auditItem(out, 1).blocked_by, blockedBy);
    }
    for (const severity of SEVERITIES) {
      const out = recordUatResult(BASE, { test: 1, result: 'issue', severity, reason: 'Nope', phaseNum: '05' }).content;
      assert.equal(out, doc({
        updated: frontmatterOf(out).updated, current: 2, rows: { 1: ['result: issue', 'reported: "Nope"', `severity: ${severity}`] },
        sum: [3, 1, 1, 1, 0, 0], gaps: ['## Gaps', '', ...gapEntry({ id: 'G-05-1', test: 1, reason: 'Nope', severity })],
      }));
    }
  });

  test('process_response calls uat.record-result for every outcome', () => {
    const block = step('process_response');
    assert.ok(block.includes('gsd_run query uat.record-result "$uat_path"'));
    for (const flags of ['--result pass', '--result skipped --reason', '--result skipped --deferred --reason',
      '--result blocked --blocked-by', '--result issue --severity']) {
      assert.ok(block.includes(flags), `process_response names \`${flags}\``);
    }
  });

  test('the user\'s words reach the verb as a data file, never as shell text', () => {
    const block = step('process_response');
    assert.ok((block.match(/--reason-file "\{reply_file\}"/g) || []).length >= 4, 'every outcome that takes a reason passes the reply file, quoted');
    assert.equal(/--reason-file [^"]/.test(block), false, 'the reply file path is always quoted (a temp path may hold spaces)');
    assert.match(block, /file-writing tool/);
    assert.equal(/<<|\$REASON|--reason[ =]"/.test(block), false, 'no heredoc and no inline reply text');
  });

  test('a refusal on the file\'s shape has a way forward that never writes the result by hand', () => {
    const block = step('process_response');
    assert.equal(block.includes('never the file'), false, 'a file-shape refusal cannot be fixed with flags');
    for (const code of ['invalid_flags', 'not_pending', 'gap_not_removable']) assert.ok(block.includes(`\`${code}\``), code);
    assert.match(block, /repair only the spot it names/);
    assert.match(block, /never write the result by hand/);
  });

  test('the UAT template sends result writes to the verb', () => {
    const template = read('gsd-core/templates/UAT.md');
    assert.ok(template.includes('uat.record-result'));
    assert.equal(/OVERWRITE result field|OVERWRITE counts|- Update Summary counts|append to Gaps section/.test(template), false);
  });

  test('no batching instruction remains in verify-work or its elaboration', () => {
    for (const [label, text] of [['verify-work.md', verifyWork], ['elaboration.md', elaboration]]) {
      assert.equal(/batched|every 5 pass|in memory\. write/i.test(text), false, `${label} still batches writes`);
    }
    assert.ok(tag('update_rules').includes('written when it is given'));
    assert.ok(tag('success_criteria').includes('uat.record-result'));
  });

  test('the skip branch states the session / gate split', () => {
    const block = step('process_response');
    assert.ok(block.includes('A plain skip does not hold up the session (`uat.complete-session` counts it as done) but blocks `phase uat-passed`: only a deferred follow-up passes that gate.'));
  });

  test('the --uat-only canonicalization describes the predicate correctly', () => {
    assert.equal(verifyWork.includes('skipped without a reason'), false, 'the predicate does not pass any skip with a reason');
    assert.ok(verifyWork.includes('no skipped row that is not a deferred follow-up'));
  });

  test('create_uat_file and the UAT template count blocked tests', () => {
    assert.ok(step('create_uat_file').includes('verify-work/steps/uat-file-format.md'), 'the step names the format file');
    assert.ok(/\nskipped: 0\nblocked: 0\n\n## Gaps/.test(read('gsd-core/workflows/verify-work/steps/uat-file-format.md')), 'the format lists blocked');
    const template = read('gsd-core/templates/UAT.md');
    assert.ok(template.includes('- Tracks: total, passed, issues, pending, skipped, blocked'));
    assert.ok(/\nskipped: 0\nblocked: 0\n\n## Gaps/.test(template), 'the good example lists blocked');
  });
});
