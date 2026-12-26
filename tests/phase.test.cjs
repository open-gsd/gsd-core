// docs-guard-exempt: docs/adr/3524-...md is cited only in a References comment; never read.
// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * GSD Tools Tests - Phase
 *
 * Consolidated from 20 → 4 test files (issue #3740). This file covers the
 * CJS phase CLI layer (phase.cjs + gsd-tools.cjs): add, remove, complete,
 * list, insert, and all regression tests for bugs in that layer.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

const { runGsdTools, runGsdToolsCaptured, createTempProject, cleanup } = require('./helpers.cjs');
const { splitTableRow } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { parseRoadmapStatusCell, WIRE_STATUS } = require('../gsd-core/bin/lib/phase-status.cjs');
const { scanPhasePlans } = require('../gsd-core/bin/lib/plan-scan.cjs');
const { writeMethodFailurePreload } = require('./helpers/fs-failure.cjs');
const { runToolsKeepingStderr: runTools } = require('./helpers/gsd-tools-cli.cjs');

function normalizePhaseToken(token) {
  return String(token).replace(/\d+/g, (digits) => String(Number(digits)));
}

function phaseTokenFromDirName(name) {
  const match = name.match(/^(?:[A-Z][A-Z0-9]*-)?(\d+[A-Z]?(?:\.\d+)*)/i);
  return match ? match[1] : null;
}

/**
 * platformWriteSync writes through open descriptors (#5759): the exclusive temp file and the
 * direct-write fallback both reach `fs.writeFileSync(fd, ...)`, never a path. A mock that fails
 * a write by PATH therefore resolves the descriptor back to the path it was opened for.
 * Returns `pathOf(target)` for a writeFileSync target (a path or a descriptor).
 */
function installFdPathResolver(t) {
  const fdPaths = new Map();
  const realOpen = fs.openSync;
  t.mock.method(fs, 'openSync', function (p, ...rest) {
    const fd = realOpen.call(this, p, ...rest);
    fdPaths.set(fd, String(p));
    return fd;
  });
  return (target) => (typeof target === 'number' ? (fdPaths.get(target) ?? '') : String(target));
}

/** True when `candidate` is `base` itself or one of its platformWriteSync temp siblings. */
function isWriteTargetOrTemp(candidate, base) {
  return candidate === base || candidate.startsWith(`${base}.tmp.`);
}

function writePassedVerificationForPhase(tmpDir, phase) {
  const phasesDir = path.join(tmpDir, '.planning', 'phases');
  const wanted = normalizePhaseToken(phase);
  const phaseDirName = fs.readdirSync(phasesDir)
    .find((name) => normalizePhaseToken(phaseTokenFromDirName(name) || '') === wanted);

  assert.ok(phaseDirName, `expected phase directory for Phase ${phase}`);

  const phaseDir = path.join(phasesDir, phaseDirName);
  fs.writeFileSync(
    path.join(phaseDir, `${phase}-VERIFICATION.md`),
    ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
  );
}

function runVerifiedPhaseComplete(args, tmpDir, env) {
  const argv = Array.isArray(args)
    ? args
    : (args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [])
        .map((t) => t.replace(/"([^"]*)"/g, '$1').replace(/'([^']*)'/g, '$1'));
  const completeIdx = argv.findIndex((token, index) => token === 'complete' && argv[index - 1] === 'phase');
  assert.notEqual(completeIdx, -1, `expected phase complete command, got ${argv.join(' ')}`);
  const phase = argv[completeIdx + 1];
  assert.ok(phase, `expected phase number in command ${argv.join(' ')}`);
  writePassedVerificationForPhase(tmpDir, phase);
  return runGsdTools(args, tmpDir, env);
}

function writePhaseCompleteVerificationGateFixture(tmpDir, verificationStatus) {
  const planningDir = path.join(tmpDir, '.planning');
  const phase1Dir = path.join(planningDir, 'phases', '01-foundation');
  const phase2Dir = path.join(planningDir, 'phases', '02-api');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.mkdirSync(phase2Dir, { recursive: true });

  fs.writeFileSync(
    path.join(planningDir, 'ROADMAP.md'),
    [
      '# Roadmap',
      '',
      '- [ ] Phase 1: Foundation',
      '- [ ] Phase 2: API',
      '',
      '### Phase 1: Foundation',
      '**Goal:** Setup',
      '**Plans:** 1 plans',
      '',
      '### Phase 2: API',
      '**Goal:** Build API',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 01. Foundation | 0/1 | Not started | - |',
      '| 02. API | 0/1 | Not started | - |',
      '',
    ].join('\n'),
  );

  fs.writeFileSync(
    path.join(planningDir, 'STATE.md'),
    [
      '# State',
      '',
      '**Current Phase:** 01',
      '**Current Phase Name:** Foundation',
      '**Status:** In progress',
      '**Current Plan:** 01-01',
      '**Last Activity:** 2025-01-01',
      '**Last Activity Description:** Working on phase 1',
      '',
    ].join('\n'),
  );

  fs.writeFileSync(path.join(phase1Dir, '01-01-PLAN.md'), '# Plan\n');
  fs.writeFileSync(path.join(phase1Dir, '01-01-SUMMARY.md'), '# Summary\n');

  if (verificationStatus !== null) {
    fs.writeFileSync(
      path.join(phase1Dir, '01-VERIFICATION.md'),
      [
        '---',
        `status: ${verificationStatus}`,
        '---',
        '',
        '# Verification',
        '',
      ].join('\n'),
    );
  }
}

describe('phases list command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('empty phases directory returns empty array', () => {
    const result = runGsdTools('phases list', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.directories, [], 'directories should be empty');
    assert.strictEqual(output.count, 0, 'count should be 0');
  });

  test('lists phase directories sorted numerically', () => {
    // Create out-of-order directories
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '10-final'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });

    const result = runGsdTools('phases list', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.count, 3, 'should have 3 directories');
    assert.deepStrictEqual(
      output.directories,
      ['01-foundation', '02-api', '10-final'],
      'should be sorted numerically'
    );
  });

  test('handles decimal phases in sort order', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02.1-hotfix'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02.2-patch'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-ui'), { recursive: true });

    const result = runGsdTools('phases list', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.directories,
      ['02-api', '02.1-hotfix', '02.2-patch', '03-ui'],
      'decimal phases should sort correctly between whole numbers'
    );
  });

  test('--type plans lists only PLAN.md files', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '# Plan 2');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(phaseDir, 'RESEARCH.md'), '# Research');

    const result = runGsdTools('phases list --type plans', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.files.sort(),
      ['01-01-PLAN.md', '01-02-PLAN.md'],
      'should list only PLAN files'
    );
  });

  test('--type summaries lists only SUMMARY.md files', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary 1');
    fs.writeFileSync(path.join(phaseDir, '01-02-SUMMARY.md'), '# Summary 2');

    const result = runGsdTools('phases list --type summaries', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.files.sort(),
      ['01-01-SUMMARY.md', '01-02-SUMMARY.md'],
      'should list only SUMMARY files'
    );
  });

  test('--phase filters to specific phase directory', () => {
    const phase01 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    const phase02 = path.join(tmpDir, '.planning', 'phases', '02-api');
    fs.mkdirSync(phase01, { recursive: true });
    fs.mkdirSync(phase02, { recursive: true });
    fs.writeFileSync(path.join(phase01, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(phase02, '02-01-PLAN.md'), '# Plan');

    const result = runGsdTools('phases list --type plans --phase 01', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.files, ['01-01-PLAN.md'], 'should only list phase 01 plans');
    assert.strictEqual(output.phase_dir, 'foundation', 'should report phase name without number prefix');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap get-phase command
// ─────────────────────────────────────────────────────────────────────────────

// #1729 regression: a phase header may carry a parenthetical tag BEFORE the
// colon — `### Phase 26 (Cluster B): Title`. The header regexes built
// `Phase\s+<num>` immediately followed by the colon delimiter, so the resolver
// returned found:false and phase commands silently no-op'd (the failure is
// silent — not-found, not an error — so an author can lose work without a
// signal). The fix injects a shared OPTIONAL_PHASE_TAG_SOURCE fragment at every
// header call site, mirroring how `[...]` is already tolerated before `Phase`.
//
// Parity assertion (per the #3537/#3599 generative-fix discipline): a pre-colon
// tag must resolve the SAME phase as the equivalent post-colon tag, padding
// tolerance must survive, and the optional tag must not enable cross-phase
// false matches. A shared seam + parity test keeps the next call site from
// drifting back undetected.
describe('#1729 regression: parenthetical tag before the colon in a phase header', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeRoadmap(lines) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', ''].concat(lines, ['']).join('\n'),
    );
  }

  function getPhase(query) {
    const result = runGsdTools(['roadmap', 'get-phase', String(query)], tmpDir);
    assert.ok(result.success, `get-phase ${query} failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('resolves a header whose tag sits before the colon (the reported bug)', () => {
    writeRoadmap([
      '### Phase 26 (Cluster B): Engine-adapter caveats',
      'Plans: 2',
    ]);
    const phase = getPhase(26);
    assert.equal(phase.found, true, 'pre-colon-tagged phase must resolve');
    assert.equal(
      phase.phase_name,
      'Engine-adapter caveats',
      'the pre-colon tag must be excluded from the resolved name',
    );
  });

  test('a pre-colon tag resolves the same phase as a post-colon tag', () => {
    // Post-colon placement is the documented workaround and already worked.
    // Both placements must resolve found:true for the same phase number; the
    // only contracted difference is that a post-colon tag is part of the title.
    writeRoadmap(['### Phase 26: Engine-adapter caveats (Cluster B)', 'Plans: 2']);
    const post = getPhase(26);
    assert.equal(post.found, true);
    assert.equal(post.phase_name, 'Engine-adapter caveats (Cluster B)');

    writeRoadmap(['### Phase 26 (Cluster B): Engine-adapter caveats', 'Plans: 2']);
    const pre = getPhase(26);
    assert.equal(pre.found, true, 'pre-colon placement must resolve like post-colon');
    assert.equal(pre.phase_number, post.phase_number);
  });

  test('padding tolerance (#3537) survives: both `6` and `06` resolve a tagged header', () => {
    writeRoadmap(['### Phase 6 (Cluster B): Padded test', 'Plans: 1']);
    const unpadded = getPhase(6);
    const padded = getPhase('06');
    assert.equal(unpadded.found, true, 'unpadded query must resolve');
    assert.equal(padded.found, true, 'padded query must resolve');
    assert.equal(padded.phase_name, unpadded.phase_name, 'padded/unpadded must agree');
    assert.equal(unpadded.phase_name, 'Padded test');
  });

  test('decimal sub-phase headers tolerate a pre-colon tag', () => {
    writeRoadmap([
      '### Phase 26 (Cluster B): Base',
      'Plans: 1',
      '',
      '### Phase 26.1 (Sub tag): Decimal subphase',
      'Plans: 1',
    ]);
    const sub = getPhase('26.1');
    assert.equal(sub.found, true, 'decimal sub-phase with pre-colon tag must resolve');
    assert.equal(sub.phase_name, 'Decimal subphase');
  });

  test('the optional tag does not enable a cross-phase false match', () => {
    // `0*2` must not latch onto `Phase 26 (...)`: querying phase 2 against a
    // roadmap that only has phase 26 must still report not-found.
    writeRoadmap(['### Phase 26 (Cluster B): Engine caveats', 'Plans: 1']);
    assert.equal(getPhase(2).found, false, 'phase 2 must not match phase 26');
    assert.equal(getPhase(26).found, true, 'sanity: phase 26 still resolves');
  });

  test('exposes a shared OPTIONAL_PHASE_TAG_SOURCE seam to prevent call-site drift', () => {
    const phaseId = require('../gsd-core/bin/lib/phase-id.cjs');
    assert.equal(
      typeof phaseId.OPTIONAL_PHASE_TAG_SOURCE,
      'string',
      'the shared tag fragment must be exported so every header site composes it',
    );
    const re = new RegExp(`Phase\\s+0*26${phaseId.OPTIONAL_PHASE_TAG_SOURCE}:`);
    assert.ok(re.test('### Phase 26 (Cluster B): X'), 'seam matches a pre-colon tag');
    assert.ok(re.test('### Phase 26: X'), 'seam stays optional when no tag is present');
  });

  test('#2128: the pre-colon tag is length-bounded so the tag clause cannot ReDoS', () => {
    // The tag body `[^)\n]*` was unbounded, making the optional-group + /g scan
    // quadratic on adversarial ROADMAP.md/STATE.md (a long run of `(` after a
    // header). Bounding it to {0,200} keeps the match linear; a 200-char tag body
    // still matches (real tags are a handful of chars), 201 does not.
    const phaseId = require('../gsd-core/bin/lib/phase-id.cjs');
    const re = new RegExp(`Phase\\s+0*26${phaseId.OPTIONAL_PHASE_TAG_SOURCE}\\s*:`);
    // Boundary coverage (CLAUDE.md): limit-1, limit, limit+1.
    assert.ok(re.test(`### Phase 26 (${'x'.repeat(199)}): T`), 'a 199-char tag body (limit-1) is within the bound');
    assert.ok(re.test(`### Phase 26 (${'x'.repeat(200)}): T`), 'a 200-char tag body (limit) is within the bound');
    assert.ok(!re.test(`### Phase 26 (${'x'.repeat(201)}): T`), 'a 201-char tag body (limit+1) exceeds the bound');
    // Linearity guard: the adversarial input that was ~18.8s unbounded resolves
    // near-instantly now. Assert bounded work, not wall-clock (no clock seam):
    // the bounded source contains an explicit upper repetition limit.
    assert.match(phaseId.OPTIONAL_PHASE_TAG_SOURCE, /\{0,\d+\}/, 'tag body must carry an explicit upper bound');
  });

  test('enumeration (roadmap analyze) lists a pre-colon-tagged phase, not just the resolver', () => {
    // The resolver (get-phase) and the capture-all enumeration regexes are
    // separate code paths. Fixing only the resolver left `roadmap analyze`
    // silently dropping a tagged phase from its phase list — wrong phase_count,
    // progress_percent, and next_phase. Both a tagged and an untagged phase must
    // appear so the enumeration is coherent with the resolver.
    writeRoadmap([
      '### Phase 26 (Cluster B): Engine-adapter caveats',
      'Plans: 1',
      '',
      '### Phase 27: Coordinator playbook',
      'Plans: 1',
    ]);
    const result = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(result.success, `roadmap analyze failed: ${result.error}`);
    const analysis = JSON.parse(result.output);
    const numbers = analysis.phases.map((p) => p.number);
    assert.ok(numbers.includes('26'), 'tagged phase 26 must appear in enumeration');
    assert.ok(numbers.includes('27'), 'untagged phase 27 must appear in enumeration');
    assert.equal(analysis.phase_count, 2, 'tagged phase must count toward phase_count');
    const p26 = analysis.phases.find((p) => p.number === '26');
    assert.equal(p26.name, 'Engine-adapter caveats', 'pre-colon tag must be excluded from the enumerated name');
  });

  test('phase remove renumbers a later tagged header and preserves its tag', () => {
    // The renumber-on-removal rewrite (phase.cts) captured `(num)(\s*:)`, so a
    // later pre-colon-tagged header was skipped — leaving a stale/duplicate
    // number after an earlier phase was removed. The tag must survive the
    // rewrite (it is folded into the re-emitted suffix, not dropped).
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 1: Foundation',
        '**Goal:** Setup',
        '',
        '### Phase 2: Auth',
        '**Goal:** Authentication',
        '',
        '### Phase 3 (Cluster B): Features',
        '**Goal:** Core features',
        '',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `phase remove failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      /###\s*Phase 2 \(Cluster B\): Features/.test(roadmap),
      `tagged header must renumber 3->2 and keep its tag; got:\n${roadmap}`,
    );
    assert.ok(!/Phase 3 \(Cluster B\)/.test(roadmap), 'old number 3 must be gone');
  });

  test('the literal enumeration mirror stays equivalent to the exported seam (drift guard)', () => {
    // Resolver sites compose OPTIONAL_PHASE_TAG_SOURCE; literal enumeration sites
    // inline `(?:\s*\([^)\n]{0,200}\))?`. If one is edited without the other the
    // two header families silently diverge (the body is bounded to {0,200} in
    // both since #2128 — a ReDoS fix that MUST stay in lockstep). Assert
    // behavioral equivalence over a representative header corpus.
    const phaseId = require('../gsd-core/bin/lib/phase-id.cjs');
    const LITERAL_MIRROR = '(?:\\s*\\([^)\\n]{0,200}\\))?';
    const seam = new RegExp(`^Phase\\s+26${phaseId.OPTIONAL_PHASE_TAG_SOURCE}\\s*:`);
    const mirror = new RegExp(`^Phase\\s+26${LITERAL_MIRROR}\\s*:`);
    for (const sample of [
      'Phase 26: X',
      'Phase 26 (Cluster B): X',
      'Phase 26 (a) (b): X',
      'Phase 26 (unterminated: X',
      'Phase 26  :  X',
    ]) {
      assert.equal(
        seam.test(sample),
        mirror.test(sample),
        `seam and literal mirror must agree on: ${JSON.stringify(sample)}`,
      );
    }
  });
});


describe('phase next-decimal command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('returns X.1 when no decimal phases exist', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-feature'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '07-next'), { recursive: true });

    const result = runGsdTools('phase next-decimal 06', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.next, '06.1', 'should return 06.1');
    assert.deepStrictEqual(output.existing, [], 'no existing decimals');
  });

  test('increments from existing decimal phases', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-feature'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.1-hotfix'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.2-patch'), { recursive: true });

    const result = runGsdTools('phase next-decimal 06', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.next, '06.3', 'should return 06.3');
    assert.deepStrictEqual(output.existing, ['06.1', '06.2'], 'lists existing decimals');
  });

  test('handles gaps in decimal sequence', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-feature'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.1-first'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.3-third'), { recursive: true });

    const result = runGsdTools('phase next-decimal 06', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // Should take next after highest, not fill gap
    assert.strictEqual(output.next, '06.4', 'should return 06.4, not fill gap at 06.2');
  });

  test('handles single-digit phase input', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-feature'), { recursive: true });

    const result = runGsdTools('phase next-decimal 6', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.next, '06.1', 'should normalize to 06.1');
    assert.strictEqual(output.base_phase, '06', 'base phase should be padded');
  });

  test('returns error if base phase does not exist', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-start'), { recursive: true });

    const result = runGsdTools('phase next-decimal 06', tmpDir);
    assert.ok(result.success, `Command should succeed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'base phase not found');
    assert.strictEqual(output.next, '06.1', 'should still suggest 06.1');
  });

  // #4569: cmdPhaseNextDecimal migrated to the shared scanExistingDecimalPhaseNumbers
  // helper (also consumed by cmdPhaseInsert), which counts a checklist-only decimal
  // bullet even when no heading and no on-disk directory exist for it yet.
  test('#4569: sees a checklist-only decimal with no heading and no on-disk directory', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-something'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup

- [ ] Phase 3.1: Something
`
    );

    const result = runGsdTools('phase next-decimal 3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.next, '03.2', 'checklist-only 3.1 must be counted, not just headings/dirs');
    assert.deepStrictEqual(output.existing, ['03.1'], 'checklist-only decimal listed as existing');
  });

  // Phase 6 (#5007): scanExistingDecimalPhaseNumbers's ROADMAP-heading regex
  // migrated off its hand-rolled `#{2,4}\s*Phase\s+` literal. Boundary
  // coverage at the decimal-count edges the migration must not disturb.
  test('#5007: decimal count boundary — base.1, base.9, base.10', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 7: Base',
        '**Goal:** Setup',
        '',
        '### Phase 7.1: First decimal',
        '**Goal:** One',
        '',
        '### Phase 7.9: Ninth decimal',
        '**Goal:** Nine',
        '',
        '### Phase 7.10: Tenth decimal',
        '**Goal:** Ten',
        '',
      ].join('\n'),
    );
    const result = runGsdTools('phase next-decimal 7', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.existing.sort(), ['07.1', '07.10', '07.9'].sort());
    assert.strictEqual(output.next, '07.11', 'next after the max existing decimal (10) is 11');
  });

  test('#5007: no-decimal-siblings case — next is base.1', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '### Phase 8: Base only', '**Goal:** Setup', ''].join('\n'),
    );
    const result = runGsdTools('phase next-decimal 8', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.existing, []);
    assert.strictEqual(output.next, '08.1');
  });

  // fast-check property (CLAUDE.md RULESET.TESTS.property-based-testing):
  // for any generated set of sibling decimal headings under a base phase,
  // the scan never returns a duplicate or an out-of-range subphase number.
  test('#5007 property: decimal scan never returns a duplicate or out-of-range subphase for generated siblings', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 90 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: 0, maxLength: 8 }),
        (base, siblings) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5007-decimal-fc-'));
          try {
            fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true });
            const lines = ['# Roadmap', '', `### Phase ${base}: Base`, '**Goal:** Setup', ''];
            for (const n of siblings) {
              lines.push(`### Phase ${base}.${n}: Sibling ${n}`, '**Goal:** Work', '');
            }
            fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), lines.join('\n'));

            const result = runGsdTools(`phase next-decimal ${base}`, dir);
            if (!result.success) return false;
            const output = JSON.parse(result.output);
            const existingNums = output.existing.map((tok) => parseInt(tok.split('.')[1], 10));

            // No duplicates.
            if (new Set(existingNums).size !== existingNums.length) return false;
            // Every reported number is exactly one of the generated siblings
            // (no out-of-range / spurious values).
            const expected = new Set(siblings);
            if (existingNums.length !== expected.size) return false;
            return existingNums.every((n) => expected.has(n));
          } finally {
            cleanup(dir);
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase-plan-index command
// ─────────────────────────────────────────────────────────────────────────────


describe('phase-plan-index command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('empty phase directory returns empty plans array', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-api'), { recursive: true });

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase, '03', 'phase number correct');
    assert.deepStrictEqual(output.plans, [], 'plans should be empty');
    assert.deepStrictEqual(output.waves, {}, 'waves should be empty');
    assert.deepStrictEqual(output.incomplete, [], 'incomplete should be empty');
    assert.strictEqual(output.has_checkpoints, false, 'no checkpoints');
    assert.ok(output.warning === undefined, 'truly empty dir must not emit a warning');
  });

  test('phase dir whose slug leads with a year still resolves and indexes plans (#2232)', () => {
    // Roadmap phase name "2026 Photos & Performance" → dir
    // "14-2026-photos-performance". extractPhaseToken over-collected the year
    // into the token ("14-2026"), so phase-plan-index reported plans: [] while
    // the plans existed on disk.
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '14-2026-photos-performance');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '14-01-PLAN.md'), '---\nwave: 1\n---\n');
    fs.writeFileSync(path.join(phaseDir, '14-02-PLAN.md'), '---\nwave: 1\n---\n');

    const result = runGsdTools('phase-plan-index 14', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans.length, 2, 'plans found despite year-leading slug');
    assert.ok(output.warning === undefined, `canonical plans must not warn, got: ${output.warning}`);
  });

  // #2893 — when the planner produces filenames that don't match the canonical
  // `{padded_phase}-{NN}-PLAN.md` contract, the executor used to silently see
  // plan_count: 0 with no signal. Now the response must include a `warning`
  // field naming every offender, so the user gets an actionable error instead
  // of "execute-phase blocked, no clue why".
  test('non-canonical plan filenames surface a warning naming each offender (#2893)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    // The reporter's exact symptom: planner wrote `{phase-id}-PLAN-{N}-{slug}.md`.
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-01-foundation.md'), '---\n---\n');
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-02-api.md'), '---\n---\n');

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans.length, 0, 'non-canonical files are not silently accepted');
    assert.ok(typeof output.warning === 'string', 'warning field must be present');
    assert.ok(output.warning.includes('01-PLAN-01-foundation.md'), 'warning names the first offender');
    assert.ok(output.warning.includes('01-PLAN-02-api.md'), 'warning names the second offender');
    assert.ok(
      output.warning.includes('{padded_phase}-{NN}-PLAN.md'),
      'warning cites the canonical pattern so user knows what to rename to',
    );
  });

  test('canonical plans suppress the warning even alongside derivative files (#2893)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Canonical plan + the legitimate derivative artifacts the planner emits.
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n');
    fs.writeFileSync(path.join(phaseDir, '03-PLAN-OUTLINE.md'), '# outline\n');
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.pre-bounce.md'), '---\n---\n');

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans.length, 1, 'canonical plan detected');
    assert.ok(
      output.warning === undefined,
      `outline and pre-bounce files must not trigger the warning, got: ${output.warning}`,
    );
  });

  // #2893 parity — find-phase reads the same phase directory and applies the
  // same canonical filter, so it must emit the same warning shape. Without
  // these tests the two code paths could silently diverge.
  test('find-phase: non-canonical plan filenames surface the same warning (#2893 parity)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-01-foundation.md'), '---\n---\n');
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-02-api.md'), '---\n---\n');

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase directory found');
    assert.deepStrictEqual(output.plans, [], 'non-canonical files are not silently accepted');
    assert.ok(typeof output.warning === 'string', 'warning field must be present');
    assert.ok(output.warning.includes('01-PLAN-01-foundation.md'), 'warning names the first offender');
    assert.ok(output.warning.includes('01-PLAN-02-api.md'), 'warning names the second offender');
    assert.ok(
      output.warning.includes('{padded_phase}-{NN}-PLAN.md'),
      'warning cites the canonical pattern',
    );
  });

  test('find-phase: canonical plans + derivatives suppress the warning (#2893 parity)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n');
    fs.writeFileSync(path.join(phaseDir, '03-PLAN-OUTLINE.md'), '# outline\n');
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.pre-bounce.md'), '---\n---\n');

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.plans, ['03-01-PLAN.md'], 'canonical plan detected');
    assert.ok(
      output.warning === undefined,
      `outline and pre-bounce files must not trigger the warning, got: ${output.warning}`,
    );
  });

  // #2893 parity — `phases list --type plans` aggregates across phase dirs
  // and prefixes each warning with `${dir}: ` so the user can locate the
  // offending phase. Test mirrors the find-phase pair but accounts for that
  // prefix in the assertion.
  test('phases list --type plans: non-canonical filenames surface a per-dir warning (#2893 parity)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-01-foundation.md'), '---\n---\n');
    fs.writeFileSync(path.join(phaseDir, '01-PLAN-02-api.md'), '---\n---\n');

    const result = runGsdTools('phases list --type plans --phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.files, [], 'non-canonical files are not silently accepted');
    assert.ok(typeof output.warning === 'string', 'warning field must be present');
    assert.ok(output.warning.includes('03-api:'), 'warning is prefixed with the offending phase dir');
    assert.ok(output.warning.includes('01-PLAN-01-foundation.md'), 'warning names the first offender');
    assert.ok(output.warning.includes('01-PLAN-02-api.md'), 'warning names the second offender');
    assert.ok(
      output.warning.includes('{padded_phase}-{NN}-PLAN.md'),
      'warning cites the canonical pattern',
    );
  });

  test('phases list --type plans: canonical plans suppress the warning (#2893 parity)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n');
    fs.writeFileSync(path.join(phaseDir, '03-PLAN-OUTLINE.md'), '# outline\n');
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.pre-bounce.md'), '---\n---\n');

    const result = runGsdTools('phases list --type plans --phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.files, ['03-01-PLAN.md'], 'canonical plan detected');
    assert.ok(
      output.warning === undefined,
      `outline and pre-bounce files must not trigger the warning, got: ${output.warning}`,
    );
  });

  test('extracts single plan with frontmatter', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      `---
wave: 1
autonomous: true
objective: Set up database schema
files-modified: [prisma/schema.prisma, src/lib/db.ts]
---

## Task 1: Create schema
## Task 2: Generate client
`
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans.length, 1, 'should have 1 plan');
    assert.strictEqual(output.plans[0].id, '03-01', 'plan id correct');
    assert.strictEqual(output.plans[0].wave, 1, 'wave extracted');
    assert.strictEqual(output.plans[0].autonomous, true, 'autonomous extracted');
    assert.strictEqual(output.plans[0].objective, 'Set up database schema', 'objective extracted');
    assert.deepStrictEqual(output.plans[0].files_modified, ['prisma/schema.prisma', 'src/lib/db.ts'], 'files extracted');
    assert.strictEqual(output.plans[0].task_count, 2, 'task count correct');
    assert.strictEqual(output.plans[0].has_summary, false, 'no summary yet');
  });

  test('groups multiple plans by wave (DAG-bucketing: 03-03 depends on 03-01 and 03-02)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      [
        '---',
        'wave: 1',
        'autonomous: true',
        'objective: Database setup',
        'depends_on: []',
        '---',
        '',
        '## Task 1: Schema',
      ].join('\n')
    );

    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      [
        '---',
        'wave: 1',
        'autonomous: true',
        'objective: Auth setup',
        'depends_on: []',
        '---',
        '',
        '## Task 1: JWT',
      ].join('\n')
    );

    fs.writeFileSync(
      path.join(phaseDir, '03-03-PLAN.md'),
      [
        '---',
        'wave: 2',
        'autonomous: false',
        'objective: API routes',
        'depends_on:',
        '  - 03-01',
        '  - 03-02',
        '---',
        '',
        '## Task 1: Routes',
      ].join('\n')
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans.length, 3, 'should have 3 plans');
    assert.deepStrictEqual(output.waves['1'], ['03-01', '03-02'], 'wave 1 has 2 plans');
    assert.deepStrictEqual(output.waves['2'], ['03-03'], 'wave 2 has 1 plan');
    // No mismatch warning: declared wave 2 matches topo level 2
    assert.strictEqual(output.warnings, undefined, 'no warnings when declared wave matches DAG');
  });

  test('detects incomplete plans (no matching summary)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan with summary
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), `---\nwave: 1\n---\n## Task 1`);
    fs.writeFileSync(path.join(phaseDir, '03-01-SUMMARY.md'), `# Summary`);

    // Plan without summary
    fs.writeFileSync(path.join(phaseDir, '03-02-PLAN.md'), `---\nwave: 2\n---\n## Task 1`);

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans[0].has_summary, true, 'first plan has summary');
    assert.strictEqual(output.plans[1].has_summary, false, 'second plan has no summary');
    assert.deepStrictEqual(output.incomplete, ['03-02'], 'incomplete list correct');
  });

  test('phase-plan-index matches descriptive plan with prefix summary (#3101)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(path.join(phaseDir, '03-01-auth-hardening-PLAN.md'), `---\nwave: 1\n---\n## Task 1`);
    fs.writeFileSync(path.join(phaseDir, '03-01-SUMMARY.md'), `# Summary`);

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plans[0].has_summary, true, 'descriptive plan should match prefix summary');
    assert.deepStrictEqual(output.incomplete, [], 'plan should not be marked incomplete');
  });

  // #3266 CR — depends_on canonical-id mismatch: a plan named
  // '03-01-auth-hardening-PLAN.md' is stored with id '03-01-auth-hardening',
  // but a dependency declared as '03-01' was never resolving to it, silently
  // putting the dependent plan in the same wave as its prerequisite.
  test('depends_on short canonical prefix resolves against descriptive plan filename (#3266)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan 01: descriptive filename — id becomes '03-01-auth-hardening'
    fs.writeFileSync(
      path.join(phaseDir, '03-01-auth-hardening-PLAN.md'),
      `---\nwave: 1\n---\n## Task 1\n`,
    );
    // Plan 02: depends on the canonical prefix '03-01' (not the full stem)
    fs.writeFileSync(
      path.join(phaseDir, '03-02-followup-PLAN.md'),
      `---\ndepends_on:\n  - '03-01'\n---\n## Task 1\n`,
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const waves = output.waves;

    // Plan 01 must be in an earlier wave than plan 02
    const wave01 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('03-01')));
    const wave02 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('03-02')));
    assert.ok(wave01 !== undefined, 'plan 03-01-auth-hardening should appear in waves');
    assert.ok(wave02 !== undefined, 'plan 03-02-followup should appear in waves');
    assert.ok(
      Number(wave01) < Number(wave02),
      `03-02 must be in a later wave than 03-01 (got wave01=${wave01}, wave02=${wave02})`,
    );
  });

  test('detects checkpoints (autonomous: false)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      `---
wave: 1
autonomous: false
objective: Manual review needed
---

## Task 1: Review
`
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.has_checkpoints, true, 'should detect checkpoint');
    assert.strictEqual(output.plans[0].autonomous, false, 'plan marked non-autonomous');
  });

  test('phase not found returns error', () => {
    const result = runGsdTools('phase-plan-index 99', tmpDir);
    assert.ok(result.success, `Command should succeed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.error, 'Phase not found', 'should report phase not found');
  });

  // #3785 — case-insensitive depends_on resolution
  test('#3785: depends_on reference with different case resolves to correct plan', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '20-case-insensitive');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan A: filename uses uppercase suffix — plan ID becomes '20-01-Auth'
    fs.writeFileSync(
      path.join(phaseDir, '20-01-Auth-PLAN.md'),
      `---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n`,
    );
    // Plan B: depends_on uses lowercase — must still resolve to Plan A
    fs.writeFileSync(
      path.join(phaseDir, '20-02-PLAN.md'),
      `---\nwave: 2\nautonomous: true\ndepends_on:\n  - 20-01-auth\n---\n<objective>Plan B.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 20', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const waves = output.waves;

    const wave01 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('20-01')));
    const wave02 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('20-02')));
    assert.ok(wave01 !== undefined, 'plan 20-01-Auth should appear in waves');
    assert.ok(wave02 !== undefined, 'plan 20-02 should appear in waves');
    assert.ok(
      Number(wave01) < Number(wave02),
      `20-02 must be in a later wave than 20-01 (got wave01=${wave01}, wave02=${wave02}) — DAG edge dropped (case mismatch)`,
    );
    // Lock canonical casing: plan ID must be preserved as-is from the filename, not lowercased.
    const planA = output.plans.find(p => p.id.startsWith('20-01'));
    assert.strictEqual(planA.id, '20-01-Auth', 'canonical casing must be preserved in plan ID');
    // depends_on output must use canonical plan ID, not the user-typed casing.
    const planB = output.plans.find(p => p.id === '20-02');
    assert.deepStrictEqual(planB.depends_on, ['20-01-Auth'], 'depends_on output must resolve to canonical ID casing');
    // No unresolved-dep warning
    const warnings = output.warnings ?? [];
    assert.ok(
      !warnings.some(w => /unresolved/i.test(w)),
      `Unexpected unresolved-dep warning: ${JSON.stringify(warnings)}`,
    );
  });

  // #3785 — all-uppercase depends_on value resolves to an all-lowercase plan ID
  test('#3785: all-uppercase depends_on ref resolves to lowercase plan ID', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '22-uppercase-dep');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan A: all-lowercase plan ID
    fs.writeFileSync(
      path.join(phaseDir, '22-01-setup-PLAN.md'),
      `---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n`,
    );
    // Plan B: depends_on uses ALL-UPPERCASE — must still route the DAG edge to Plan A
    fs.writeFileSync(
      path.join(phaseDir, '22-02-PLAN.md'),
      `---\nwave: 2\nautonomous: true\ndepends_on:\n  - 22-01-SETUP\n---\n<objective>Plan B.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 22', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const waves = output.waves;

    const wave01 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('22-01')));
    const wave02 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('22-02')));
    assert.ok(wave01 !== undefined, 'plan 22-01-setup should appear in waves');
    assert.ok(wave02 !== undefined, 'plan 22-02 should appear in waves');
    assert.ok(
      Number(wave01) < Number(wave02),
      `22-02 must be in a later wave than 22-01 — all-uppercase dep should route correctly (got wave01=${wave01}, wave02=${wave02})`,
    );
    // depends_on output must use canonical plan ID (lowercase as-on-disk), not the uppercase ref
    const planB = output.plans.find(p => p.id === '22-02');
    assert.deepStrictEqual(planB.depends_on, ['22-01-setup'], 'depends_on output must resolve to canonical lowercase ID');
  });

  // #3785 — external (cross-phase) depends_on reference is kept as-is in output
  // The Pass 3 mapping must return the original dep string when planMap has no entry for it.
  test('#3785: external cross-phase depends_on ref is preserved as-is in output', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '23-external-dep');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan A: references a plan in a different phase (01-some-other-phase) — planMap won't have it
    fs.writeFileSync(
      path.join(phaseDir, '23-01-PLAN.md'),
      `---\nwave: 1\nautonomous: true\ndepends_on:\n  - 01-01-prereq\n---\n<objective>Plan A.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 23', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const planA = output.plans.find(p => p.id.startsWith('23-01'));
    assert.ok(planA !== undefined, 'plan 23-01 should appear in output');
    // External dep must be preserved verbatim — not dropped, not resolved
    assert.deepStrictEqual(planA.depends_on, ['01-01-prereq'], 'external cross-phase dep must be kept as-is in output');
  });

  // #3785 — mixed-case canonical prefix in depends_on resolves via canonicalToId lookup
  // e.g. depends_on: '22-01-SETUP' where extractCanonicalPlanId gives '22-01' keyed lowercase
  test('#3785: mixed-case short canonical prefix in depends_on resolves via canonicalToId', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '24-canon-case');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan A: descriptive filename — id becomes '24-01-auth-hardening'
    fs.writeFileSync(
      path.join(phaseDir, '24-01-auth-hardening-PLAN.md'),
      `---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n`,
    );
    // Plan B: depends_on uses an uppercase short prefix '24-01' — canonicalToId maps '24-01' → '24-01-auth-hardening'
    fs.writeFileSync(
      path.join(phaseDir, '24-02-followup-PLAN.md'),
      `---\nwave: 2\nautonomous: true\ndepends_on:\n  - '24-01'\n---\n<objective>Plan B.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 24', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const waves = output.waves;

    const wave01 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('24-01')));
    const wave02 = Object.keys(waves).find(w => waves[w].some(id => id.startsWith('24-02')));
    assert.ok(wave01 !== undefined, '24-01-auth-hardening should appear in waves');
    assert.ok(wave02 !== undefined, '24-02-followup should appear in waves');
    assert.ok(
      Number(wave01) < Number(wave02),
      `24-02 must be in a later wave than 24-01 via canonicalToId lookup (got wave01=${wave01}, wave02=${wave02})`,
    );
    // depends_on output: '24-01' is the canonical prefix, not in planMap directly, so falls back to dep as-is
    const planB = output.plans.find(p => p.id === '24-02-followup');
    assert.ok(planB !== undefined, '24-02-followup plan must be in output');
    // The dep '24-01' is not a planMap key (full id is '24-01-auth-hardening'), so output keeps '24-01'
    assert.deepStrictEqual(planB.depends_on, ['24-01'], 'short canonical prefix dep falls through to as-is in Pass 3 output');
  });

  // #3785 — plans with no depends_on (empty array) still emit correct output without errors
  test('#3785: plans with undefined/empty depends_on emit empty array without errors', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '25-no-deps');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Plan with no depends_on key at all
    fs.writeFileSync(
      path.join(phaseDir, '25-01-PLAN.md'),
      `---\nwave: 1\nautonomous: true\n---\n<objective>Plan A, no deps.</objective>\n`,
    );
    // Plan with explicit empty depends_on array
    fs.writeFileSync(
      path.join(phaseDir, '25-02-PLAN.md'),
      `---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan B, explicit empty deps.</objective>\n`,
    );

    const result = runGsdTools('phase-plan-index 25', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const plan01 = output.plans.find(p => p.id === '25-01');
    const plan02 = output.plans.find(p => p.id === '25-02');
    assert.ok(plan01 !== undefined, 'plan 25-01 should appear in output');
    assert.ok(plan02 !== undefined, 'plan 25-02 should appear in output');
    assert.deepStrictEqual(plan01.depends_on, [], 'plan with no depends_on key must emit empty array');
    assert.deepStrictEqual(plan02.depends_on, [], 'plan with explicit empty depends_on must emit empty array');
    // Both independent plans land in the same wave
    assert.deepStrictEqual(output.waves['1'], ['25-01', '25-02'], 'both no-dep plans should be in wave 1');
  });

  // #4924 — execute-phase's `--gaps-only` rule ("also skip non-gap_closure
  // plans") reads gap_closure off this index. The field was never emitted, so
  // every plan read as non-gap-closure and the filter selected zero plans while
  // the run reported "No matching incomplete plans" and exited cleanly.
  test('#4924: surfaces gap_closure so --gaps-only selects exactly the gap-closure plans', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '34-e8-backup');
    fs.mkdirSync(phaseDir, { recursive: true });

    // An executed standard plan (no gap_closure key).
    fs.writeFileSync(path.join(phaseDir, '34-01-PLAN.md'), '---\nwave: 1\n---\n<objective>Original plan.</objective>\n');
    fs.writeFileSync(path.join(phaseDir, '34-01-SUMMARY.md'), '---\nphase: 34\nplan: 01\n---\n# Summary\n');
    // An executed gap-closure plan: gap_closure must survive has_summary
    // flipping true (the issue saw it null both before and after the run).
    fs.writeFileSync(path.join(phaseDir, '34-21-PLAN.md'), '---\nwave: 1\ngap_closure: true\n---\n<objective>Executed gap.</objective>\n');
    fs.writeFileSync(path.join(phaseDir, '34-21-SUMMARY.md'), '---\nphase: 34\nplan: 21\n---\n# Summary\n');
    // Two ready gap-closure plans, as `/gsd-plan-phase 34 --gaps` writes them.
    fs.writeFileSync(path.join(phaseDir, '34-22-PLAN.md'), '---\nwave: 1\ngap_closure: true\n---\n<objective>Gap A.</objective>\n');
    fs.writeFileSync(path.join(phaseDir, '34-23-PLAN.md'), '---\nwave: 1\ngap_closure: true\n---\n<objective>Gap B.</objective>\n');
    // Counter-cases: incomplete plans that are NOT gap closure — an explicit
    // `false`, and an off-contract spelling the plan-gap-closure schema rejects.
    fs.writeFileSync(path.join(phaseDir, '34-24-PLAN.md'), '---\nwave: 1\ngap_closure: false\n---\n<objective>Not a gap.</objective>\n');
    fs.writeFileSync(path.join(phaseDir, '34-25-PLAN.md'), '---\nwave: 1\ngap_closure: True\n---\n<objective>Off-contract.</objective>\n');

    const result = runGsdTools('phase-plan-index 34', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);

    const gapClosureById = Object.fromEntries(output.plans.map((p) => [p.id, p.gap_closure]));
    assert.deepStrictEqual(gapClosureById, {
      '34-01': false,
      '34-21': true,
      '34-22': true,
      '34-23': true,
      '34-24': false,
      '34-25': false,
    });

    // The documented --gaps-only selection over this payload: incomplete plans
    // whose gap_closure is true. Before the fix this was [].
    const byId = new Map(output.plans.map((p) => [p.id, p]));
    assert.strictEqual(byId.get('34-21').has_summary, true);
    const gapsOnly = output.incomplete.filter((id) => byId.get(id).gap_closure === true);
    assert.deepStrictEqual(gapsOnly, ['34-22', '34-23']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3885 (ADR-3473 §8.5) / #3427 — phase-plan-index must NAME a dropped
// depends_on token instead of manufacturing a wave-mismatch verdict from it.
// ─────────────────────────────────────────────────────────────────────────────
//
// Mechanism: resolveDependencyId (phase.cts) returns null for a depends_on
// token that resolves via neither planMap nor canonicalToId;
// computeDependencyLevels silently `continue`s past it, making the dependent
// plan a DAG root. cmdPhasePlanIndex then compares that damaged wave against
// the plan's declared `wave:` and emits a "declared wave: N but depends_on
// DAG places it in wave M" warning — a verdict manufactured from the dropped
// edge, not from an author error.
//
// VERBATIM CURRENT OUTPUT (measured on this tree, e20744eac, via the real CLI
// `gsd-tools phase-plan-index 03` against a phase dir with 03-01 (wave: 1, no
// deps) and 03-02 (wave: 2, depends_on: [nonexistent-token-3427])):
//
//   "warnings": [
//     "Plan 03-02: declared wave: 2 but depends_on DAG places it in wave 1"
//   ]
//
// Note: NO mention of "nonexistent-token-3427" anywhere in `warnings` — the
// dropped token is invisible, and the manufactured wave-mismatch warning
// fires in its place. That is exactly the #3427 defect this block pins.
describe('#3885 (ADR-3473 §8.5): phase-plan-index names a dropped depends_on token instead of manufacturing a wave-mismatch verdict', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // T31 — RED today (consumer-output identity, §8.9): the emitted `warnings`
  // must name the unresolved token together with its owning plan.
  test('T31: planIndexJsonNamesTheDroppedToken_3427', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 2\nautonomous: true\ndepends_on:\n  - nonexistent-token-3427\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.ok(
      warnings.some((w) => w.includes('nonexistent-token-3427') && w.includes('03-02')),
      `warnings must name plan 03-02 and its unresolved token "nonexistent-token-3427"; got: ${JSON.stringify(warnings)}`,
    );
  });

  // T24 — RED today: the manufactured "declared wave:" verdict for 03-02 must
  // be suppressed once its dropped edge is named (T31's warning stands in its
  // place). Currently it fires (measured above):
  // "Plan 03-02: declared wave: 2 but depends_on DAG places it in wave 1".
  test('T24: droppedEdgeSuppressesTheManufacturedWaveVerdict_3427', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 2\nautonomous: true\ndepends_on:\n  - nonexistent-token-3427\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.ok(
      !warnings.some((w) => /declared wave:/.test(w) && w.includes('03-02')),
      `the manufactured wave-mismatch warning for 03-02 must be suppressed once its dropped edge is named; got: ${JSON.stringify(warnings)}`,
    );
  });

  // T25 — MUST STAY GREEN (N3): a fully-resolvable DAG with a genuinely wrong
  // declared wave must still warn. Stops T24's fix from becoming a blanket
  // suppression. Confirmed passing today (measured via the real CLI: Plan B
  // fully resolves 03-01 and the DAG places it at wave 2, but it declares
  // wave: 5, and the mismatch warning fires exactly as expected).
  test('T25: genuineWaveMismatchStillWarns', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    // Plan B fully resolves its dependency (03-01) — no dropped edge — so its
    // declared wave (5) is a genuine authoring mistake (correct DAG wave is 2).
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 5\nautonomous: true\ndepends_on:\n  - 03-01\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.ok(
      warnings.some((w) => w.includes('declared wave: 5') && w.includes('wave 2') && w.includes('03-02')),
      `a genuinely wrong declared wave (no dropped edge) must still warn; got: ${JSON.stringify(warnings)}`,
    );
  });

  // T29 (N4, #3785) is already pinned by the existing test above in this file,
  // '#3785: external cross-phase depends_on ref is preserved as-is in output'
  // (an unresolved cross-phase depends_on token IS exactly the #3785
  // scenario) — it already asserts the DISPLAY `depends_on` field passes an
  // unresolved token through verbatim. No new test added here; this phase's
  // fix must leave that test green (design N4: the display mapping stays
  // unresolved-passthrough, never routed through resolveDependencyId).

  // #3885 follow-up: the unresolved-depends_on warning embeds the token
  // VERBATIM before this fix — an attacker-authored (YAML-frontmatter)
  // token containing a newline can forge a second, fabricated warning line
  // once a consumer prints `warnings[]` one-per-line. `formatDiagnosticToken`
  // (src/io.cts, introduced for the same class in #3884) must be used to
  // escape the token so the warning stays on ONE line and the token is still
  // named (escaped), never dropped — a fix that deleted the token would also
  // pass a naive "one line" check, so each case below also asserts the
  // (escaped) token text is present.
  test('unresolved depends_on token containing a newline cannot forge a second warning line', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 2\nautonomous: true\ndepends_on:\n  - "evil\\nPlan 03-01: FORGED WARNING"\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.strictEqual(warnings.length, 1, `expected exactly one warning; got: ${JSON.stringify(warnings)}`);
    const [warning] = warnings;
    // Raw string (not trimmed): the embedded newline must be ESCAPED
    // (literal backslash-n), not a real line break — a real line break here
    // would let the attacker-authored suffix render as a forged second entry.
    assert.strictEqual(
      warning.split('\n').length,
      1,
      `warning must occupy a single line; got raw string: ${JSON.stringify(warning)}`,
    );
    assert.ok(!/^Plan 03-01: FORGED WARNING/m.test(warning), 'forged second line must not appear as its own line');
    // The token must still be NAMED — escaped, not dropped.
    assert.ok(
      warning.includes('evil\\nPlan 03-01: FORGED WARNING'),
      `escaped token must still be named in the warning; got: ${JSON.stringify(warning)}`,
    );
    assert.ok(warning.includes('03-02'), 'warning must name the owning plan');
  });

  test('unresolved depends_on token containing a double quote cannot break out of its quoting', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 2\nautonomous: true\ndepends_on:\n  - "evil\\"quote"\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.strictEqual(warnings.length, 1, `expected exactly one warning; got: ${JSON.stringify(warnings)}`);
    const [warning] = warnings;
    assert.strictEqual(
      warning.split('\n').length,
      1,
      `warning must occupy a single line; got raw string: ${JSON.stringify(warning)}`,
    );
    // The embedded quote must be ESCAPED, not left free to close the
    // surrounding quoting early.
    assert.ok(
      warning.includes('evil\\"quote'),
      `escaped token must still be named in the warning; got: ${JSON.stringify(warning)}`,
    );
    assert.ok(warning.includes('03-02'), 'warning must name the owning plan');
  });

  test('unresolved depends_on token containing a C0 control char is escaped, not passed through raw', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '03-01-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    fs.writeFileSync(
      path.join(phaseDir, '03-02-PLAN.md'),
      '---\nwave: 2\nautonomous: true\ndepends_on:\n  - "evil\\x07bell"\n---\n<objective>Plan B.</objective>\n',
    );

    const result = runGsdTools('phase-plan-index 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const warnings = output.warnings ?? [];

    assert.strictEqual(warnings.length, 1, `expected exactly one warning; got: ${JSON.stringify(warnings)}`);
    const [warning] = warnings;
    assert.strictEqual(
      warning.split('\n').length,
      1,
      `warning must occupy a single line; got raw string: ${JSON.stringify(warning)}`,
    );
    // No raw C0 control byte may survive into the warning string.
    // eslint-disable-next-line no-control-regex
    assert.ok(!/[\x00-\x1f]/.test(warning), `no raw control character may survive; got: ${JSON.stringify(warning)}`);
    assert.ok(
      warning.includes('evil\\u0007bell'),
      `escaped token must still be named in the warning; got: ${JSON.stringify(warning)}`,
    );
    assert.ok(warning.includes('03-02'), 'warning must name the owning plan');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3897 rung 4 (ADR-3473 §8.9) — shortFormToId, the recovered third
// depends_on resolution tier (D3). Today `resolveDependencyId`
// (gsd-core/bin/lib/phase.cjs) has exactly two tiers — planMap (full id) and
// canonicalToId (canonical prefix, e.g. `24-01`) — so a bare plan-number
// short form (`depends_on: ["01"]`) resolves via NEITHER and is silently
// dropped: the dependent plan collapses to a DAG root (wave 1) instead of its
// declared wave.
//
// T43 is the CONSUMER-OUTPUT identity row (ADR-3180 Decision 4(b)): it
// asserts on `phase-plan-index`'s emitted `waves` map through the REAL CLI,
// never on `resolveDependencyId`/`computeDependencyLevels` in isolation — a
// unit assertion on the resolver alone would have passed throughout this
// defect's entire life, since nothing forces a unit test to reflect what the
// consumer (execute-phase.md, partial-wave.md) actually reads.
// ─────────────────────────────────────────────────────────────────────────────
describe('#3897 rung 4 (ADR-3473 §8.9): shortFormToId, the bare plan-number depends_on tier', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // T43 — RED today: the CONSUMER-OUTPUT identity row. 26-02 depends on the
  // bare short form '01'; today that edge is dropped, so 26-02 collapses into
  // wave 1 alongside 26-01 instead of its own, later wave.
  test('T43 shortFormDependencyProducesRealWaves_3427: a bare plan-number depends_on produces REAL waves, not one collapsed wave 1', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '26-shortform');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '26-01-auth-hardening-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Plan A.</objective>\n',
    );
    // Bare plan-number short form — NOT a full id, NOT a canonical prefix.
    fs.writeFileSync(
      path.join(phaseDir, '26-02-followup-PLAN.md'),
      "---\nwave: 2\nautonomous: true\ndepends_on:\n  - '01'\n---\n<objective>Plan B.</objective>\n",
    );

    const result = runGsdTools('phase-plan-index 26', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const waves = output.waves;

    const wave01 = Object.keys(waves).find((w) => waves[w].some((id) => id.startsWith('26-01')));
    const wave02 = Object.keys(waves).find((w) => waves[w].some((id) => id.startsWith('26-02')));
    assert.ok(wave01 !== undefined, '26-01-auth-hardening should appear in waves');
    assert.ok(wave02 !== undefined, '26-02-followup should appear in waves');
    assert.ok(
      Number(wave01) < Number(wave02),
      `the bare short form '01' must resolve to 26-01-auth-hardening and place 26-02-followup in a LATER wave — today the edge is dropped and both plans collapse into the same wave (got wave01=${wave01}, wave02=${wave02})`,
    );
    // Today's defect also manufactures a wave-mismatch warning from the
    // dropped edge (declared wave: 2 but DAG places it in wave 1) — once the
    // short form resolves, that warning must be gone too.
    const warnings = output.warnings ?? [];
    assert.ok(
      !warnings.some((w) => /declared wave:/.test(w) && w.includes('26-02')),
      `no manufactured wave-mismatch warning should remain once the short form resolves; got: ${JSON.stringify(warnings)}`,
    );
  });

  // T49 — the short form must resolve IN-PHASE ONLY. A plan '01' living in a
  // DIFFERENT phase must never satisfy a same-named short-form dependency in
  // this phase — resolution is scoped per phase-plan-index invocation, never
  // global across the project.
  //
  // #3897 rung 4 (isolated correctness review, MINOR finding 5): the
  // ORIGINAL version of this test gave the target phase its OWN plan '01'
  // (27-01-real) alongside the decoy (99-01-decoy). That construction cannot
  // actually falsify a globally-scoped map: sorted plan-file order always
  // resolves '01' to whichever phase's own plan sorts first among ALL
  // candidates, and phase 27 sorts before phase 99 either way — so a
  // GLOBALLY-scoped shortFormToId would have produced the exact same
  // wave01 < wave02 result this test asserted, passing for the wrong reason.
  // Verified empirically (see the isolated review's probe): building
  // shortFormToId from the phase-scoped rawPlans vs. from the UNION of both
  // phases' rawPlans produces byte-identical `unresolved`/`level` results for
  // the original fixture shape.
  //
  // Fixed per the reviewer's own working construction: the TARGET phase has
  // NO plan of its own numbered '01' at all (only '27-05-followup'), and the
  // decoy phase's plan IS numbered '01' (11-01-decoy). Correct (per-phase)
  // behavior is that '01' does NOT resolve — the edge is dropped with the
  // existing #3427 unresolved-token warning, and 27-05 collapses to wave 1.
  // A globally-scoped map would instead let '01' resolve to 11-01-decoy, a
  // node outside this phase's rawPlans — which computeDependencyLevels can
  // never satisfy, so it manufactures a false depends_on CYCLE report
  // instead of a clean wave assignment. This construction was confirmed,
  // by direct unit probe against the real exported `buildShortFormToId` and
  // `computeDependencyLevels`, to distinguish the correct from the buggy
  // scoping — the ORIGINAL fixture shape above did not.
  test('T49 shortFormDoesNotReachAcrossPhases: a phase with NO plan of its own numbered "01" must NOT resolve depends_on: ["01"] via a same-numbered plan in a different phase', () => {
    // A decoy phase whose OWN plan is numbered '01' — the only '01' anywhere
    // in the project is in THIS phase, not phase 27.
    const decoyPhaseDir = path.join(tmpDir, '.planning', 'phases', '11-decoy');
    fs.mkdirSync(decoyPhaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(decoyPhaseDir, '11-01-decoy-PLAN.md'),
      '---\nwave: 1\nautonomous: true\ndepends_on: []\n---\n<objective>Decoy plan in a different phase.</objective>\n',
    );

    // Target phase has NO plan of its own numbered '01' — only '05'.
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '27-inphase-only');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(phaseDir, '27-05-followup-PLAN.md'),
      "---\nwave: 2\nautonomous: true\ndepends_on:\n  - '01'\n---\n<objective>Plan with a dangling short-form dependency.</objective>\n",
    );

    const result = runGsdTools('phase-plan-index 27', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);

    // The decoy phase's plan must never even appear in THIS phase's output.
    assert.ok(
      !output.plans.some((p) => p.id.startsWith('11-')),
      'a different phase\'s plan must never appear in this phase\'s plan-index output at all',
    );

    // Correct behavior: the token does not resolve in-phase, so the edge is
    // DROPPED — the #3427 unresolved-token warning fires by name, and
    // 27-05-followup collapses to wave 1 rather than being scheduled behind
    // a cross-phase phantom edge (which, per the probe above, would instead
    // surface as a manufactured depends_on cycle error, not a clean pass).
    const warnings = output.warnings ?? [];
    assert.ok(
      warnings.some((w) => /does not resolve to any plan in this phase/.test(w) && w.includes('27-05')),
      `expected an unresolved-token warning naming 27-05-followup's dangling '01' dependency; got: ${JSON.stringify(warnings)}`,
    );
    const wave05 = Object.keys(output.waves).find((w) => output.waves[w].some((id) => id.startsWith('27-05')));
    assert.strictEqual(
      wave05,
      '1',
      `27-05-followup must collapse to wave 1 (dropped edge, no valid in-phase '01') — the short form must NOT reach the decoy in phase 11; got wave ${wave05}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase-plan-index — canonical XML format (template-aligned)
// ─────────────────────────────────────────────────────────────────────────────

describe('phase-plan-index canonical format', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('files_modified: underscore key is parsed correctly', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '04-ui');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '04-01-PLAN.md'),
      `---
wave: 1
autonomous: true
files_modified: [src/App.tsx, src/index.ts]
---

<objective>
Build main application shell

Purpose: Entry point
Output: App component
</objective>

<tasks>
<task type="auto">
  <name>Task 1: Create App component</name>
  <files>src/App.tsx</files>
  <action>Create component</action>
  <verify>npm run build</verify>
  <done>Component renders</done>
</task>
</tasks>
`
    );

    const result = runGsdTools('phase-plan-index 04', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.plans[0].files_modified,
      ['src/App.tsx', 'src/index.ts'],
      'files_modified with underscore should be parsed'
    );
  });

  test('objective: extracted from <objective> XML tag, not frontmatter', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '04-ui');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '04-01-PLAN.md'),
      `---
wave: 1
autonomous: true
files_modified: []
---

<objective>
Build main application shell

Purpose: Entry point for the SPA
Output: App.tsx with routing
</objective>

<tasks>
<task type="auto">
  <name>Task 1: Scaffold</name>
  <files>src/App.tsx</files>
  <action>Create shell</action>
  <verify>build passes</verify>
  <done>App renders</done>
</task>
</tasks>
`
    );

    const result = runGsdTools('phase-plan-index 04', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.plans[0].objective,
      'Build main application shell',
      'objective should come from <objective> XML tag first line'
    );
  });

  test('task_count: counts <task> XML tags', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '04-ui');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '04-01-PLAN.md'),
      `---
wave: 1
autonomous: true
files_modified: []
---

<objective>
Create UI components
</objective>

<tasks>
<task type="auto">
  <name>Task 1: Header</name>
  <files>src/Header.tsx</files>
  <action>Create header</action>
  <verify>build</verify>
  <done>Header renders</done>
</task>

<task type="auto">
  <name>Task 2: Footer</name>
  <files>src/Footer.tsx</files>
  <action>Create footer</action>
  <verify>build</verify>
  <done>Footer renders</done>
</task>

<task type="checkpoint:human-verify" gate="blocking">
  <what-built>UI components</what-built>
  <how-to-verify>Visit localhost:3000</how-to-verify>
  <resume-signal>Type approved</resume-signal>
</task>
</tasks>
`
    );

    const result = runGsdTools('phase-plan-index 04', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.plans[0].task_count,
      3,
      'should count all 3 <task> XML tags'
    );
  });

  test('all three fields work together in canonical plan format', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '04-ui');
    fs.mkdirSync(phaseDir, { recursive: true });

    fs.writeFileSync(
      path.join(phaseDir, '04-01-PLAN.md'),
      `---
phase: 04-ui
plan: 01
type: execute
wave: 1
depends_on: []
files_modified: [src/components/Chat.tsx, src/app/api/chat/route.ts]
autonomous: true
requirements: [R1, R2]
---

<objective>
Implement complete Chat feature as vertical slice.

Purpose: Self-contained chat that can run parallel to other features.
Output: Chat component, API endpoints.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/execute-plan.md
</execution_context>

<context>
@.planning/PROJECT.md
@.planning/ROADMAP.md
</context>

<tasks>
<task type="auto">
  <name>Task 1: Create Chat component</name>
  <files>src/components/Chat.tsx</files>
  <action>Build chat UI with message list and input</action>
  <verify>npm run build</verify>
  <done>Chat component renders messages</done>
</task>

<task type="auto">
  <name>Task 2: Create Chat API</name>
  <files>src/app/api/chat/route.ts</files>
  <action>GET /api/chat and POST /api/chat endpoints</action>
  <verify>curl tests pass</verify>
  <done>CRUD operations work</done>
</task>
</tasks>

<verification>
- [ ] npm run build succeeds
- [ ] API endpoints respond correctly
</verification>
`
    );

    const result = runGsdTools('phase-plan-index 04', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const plan = output.plans[0];
    assert.strictEqual(plan.objective, 'Implement complete Chat feature as vertical slice.', 'objective from XML tag');
    assert.deepStrictEqual(plan.files_modified, ['src/components/Chat.tsx', 'src/app/api/chat/route.ts'], 'files_modified with underscore');
    assert.strictEqual(plan.task_count, 2, 'task_count from <task> XML tags');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// state-snapshot command
// ─────────────────────────────────────────────────────────────────────────────


describe('phase add command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('adds phase after highest existing', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: API
**Goal:** Build API

---
`
    );

    const result = runGsdTools('phase add User Dashboard', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, 3, 'should be phase 3');
    assert.strictEqual(output.slug, 'user-dashboard');

    // Verify directory created
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-user-dashboard')),
      'directory should be created'
    );

    // Verify ROADMAP updated
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('### Phase 3: User Dashboard'), 'roadmap should include new phase');
    assert.ok(roadmap.includes('**Depends on:** Phase 2'), 'should depend on previous');
  });

  test('handles empty roadmap', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n`
    );

    const result = runGsdTools('phase add Initial Setup', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, 1, 'should be phase 1');
  });

  test('phase add includes **Requirements**: TBD in new ROADMAP entry', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const result = runGsdTools('phase add User Dashboard', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('**Requirements**: TBD'), 'new phase entry should include Requirements TBD');
  });

  test('phase add ignores --raw instead of persisting it in the description', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const result = runGsdTools(['phase', 'add', '--raw', 'User', 'Dashboard'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('### Phase 2: User Dashboard'), 'description should exclude --raw');
    assert.ok(!roadmap.includes('--raw'), 'raw flag must not be persisted into ROADMAP.md');
  });

  test('phase add rejects unsupported flags and dangling --id', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const unsupported = runGsdTools(['phase', 'add', '--unknown', 'Dashboard'], tmpDir);
    assert.ok(!unsupported.success, 'unsupported flags should fail');
    assert.match(unsupported.error, /phase add does not support --unknown/);

    const dangling = runGsdTools(['phase', 'add', 'Dashboard', '--id'], tmpDir);
    assert.ok(!dangling.success, 'dangling --id should fail');
    assert.match(dangling.error, /--id requires a value/);
  });

  test('skips 999.x backlog phases when calculating next phase number', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: API
**Goal:** Build API

### Phase 3: UI
**Goal:** Build UI

### Phase 999.1: Future Idea A
**Goal:** Backlog item

### Phase 999.2: Future Idea B
**Goal:** Backlog item

---
`
    );

    const result = runGsdTools('phase add Dashboard', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, 4, 'should be phase 4, not 1000');
    assert.strictEqual(output.slug, 'dashboard');

    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '04-dashboard')),
      'directory should be 04-dashboard, not 1000-dashboard'
    );
  });

  test('CJS scanner [999, 1000] fixture: skips exactly 999 and returns 1001 (regression #3774)', () => {
    // Locks the BLOCKER fix in phase.cjs: guards at :610, :624, :688, :698 must
    // use === 999 (not >= 999). With >= 999, phase 1000 is excluded from the
    // max-scan and the result collapses back toward 1 instead of 1001.
    //
    // GSD_WORKSTREAM=ws1 forces the CJS fallback in phase-command-router.cjs.
    // When GSD_WORKSTREAM is set, planningDir resolves to
    //   .planning/workstreams/<ws>/ — so ROADMAP.md and phases/ live there.
    const ws = 'ws1';
    const planningBase = path.join(tmpDir, '.planning', 'workstreams', ws);
    fs.mkdirSync(path.join(planningBase, 'phases'), { recursive: true });

    fs.writeFileSync(
      path.join(planningBase, 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0',
        '',
        '### Phase 999: Backlog',
        '',
        '**Goal:** Backlog sentinel',
        '**Plans:** 0 plans',
        '',
        '### Phase 1000: First Four-Digit Phase',
        '',
        '**Goal:** First canonical phase above backlog sentinel',
        '**Requirements**: TBD',
        '**Plans:** 1 plans',
        '',
        'Plans:',
        '- [x] 1000-01 (initial work)',
        '',
        '---',
        '*Last updated: 2026-05-21*',
        '',
      ].join('\n')
    );

    // Create matching phase directories on disk (inside the workstream planning dir)
    fs.mkdirSync(path.join(planningBase, 'phases', '999-backlog'), { recursive: true });
    fs.mkdirSync(path.join(planningBase, 'phases', '1000-first-four-digit'), { recursive: true });

    const result = runGsdTools('phase add After One Thousand', tmpDir, { GSD_WORKSTREAM: ws });
    assert.ok(result.success, `CJS phase add failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // Must be 1001: skips 999 (backlog sentinel), keeps 1000, adds 1.
    // With the old >= 999 guard: phase 1000 is excluded → max stays 0 → result = 1.
    assert.strictEqual(output.phase_number, 1001, 'CJS scanner must return 1001, not 1 (regression #3774)');
    assert.ok(
      fs.existsSync(path.join(planningBase, 'phases', '1001-after-one-thousand')),
      'directory should be 1001-after-one-thousand'
    );
  });

  // #2390 — phase.add title/goal split-or-warn regression coverage.
  test('phase add with a short, title-shaped description has no warning key', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const result = runGsdTools(['phase', 'add', 'Add auth'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.name, 'Add auth');
    assert.ok(!('warning' in output), 'short title-shaped description should not produce a warning');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('### Phase 2: Add auth'), 'roadmap should include the new phase header');
  });

  test('phase add with a goal-shaped (long, multi-sentence) description surfaces a warning but still creates the phase (regression #2390)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const goalShaped =
      'Add a comprehensive authentication and authorization system with OAuth2 support. ' +
      'This will also include session management and rate limiting for the public API.';

    const result = runGsdTools(['phase', 'add', goalShaped], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // Negative proof: before the #2390 fix, phase.add emitted no `warning` key
    // for ANY description, however goal-shaped -- the paragraph landed silently
    // in the phase title with no signal in the JSON result. This assertion
    // fails on the pre-fix tree.
    assert.ok(
      typeof output.warning === 'string' && output.warning.length > 0,
      'goal-shaped description should surface a warning field'
    );
    assert.match(output.warning, /goal-shaped/);

    // The phase must still be created -- the warning surfaces the gap, it
    // does not block the write or mangle ROADMAP.md (preserves the two-layer
    // slash-command vs. raw-CLI interface: the CLI stays a strict primitive).
    assert.strictEqual(output.phase_number, 2);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes(`### Phase 2: ${goalShaped}`),
      'phase should still be created verbatim despite the warning'
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, output.directory)),
      'phase directory should still be created'
    );
  });

  test('phase add title-length boundary: 79/80/81 chars (regression #2390)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const underLimit = 'A'.repeat(79); // limit - 1
    const atLimit = 'A'.repeat(80); // limit
    const overLimit = 'A'.repeat(81); // limit + 1

    const underResult = runGsdTools(['phase', 'add', underLimit], tmpDir);
    assert.ok(underResult.success, `Command failed: ${underResult.error}`);
    assert.ok(
      !('warning' in JSON.parse(underResult.output)),
      '79 chars (limit-1) should not warn'
    );

    const atResult = runGsdTools(['phase', 'add', atLimit], tmpDir);
    assert.ok(atResult.success, `Command failed: ${atResult.error}`);
    assert.ok(!('warning' in JSON.parse(atResult.output)), '80 chars (limit) should not warn');

    const overResult = runGsdTools(['phase', 'add', overLimit], tmpDir);
    assert.ok(overResult.success, `Command failed: ${overResult.error}`);
    const overOutput = JSON.parse(overResult.output);
    assert.ok(
      typeof overOutput.warning === 'string' && overOutput.warning.length > 0,
      '81 chars (limit+1) should warn'
    );
  });

  test('phase add rejects an empty description (unaffected by the #2390 warning heuristic)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n`
    );

    const result = runGsdTools(['phase', 'add', ''], tmpDir);
    assert.ok(!result.success, 'empty description should still fail');
    assert.match(result.error, /description required/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase add — orphan directory collision prevention (#2026)
// ─────────────────────────────────────────────────────────────────────────────

describe('#3163: phase add inserts in the active milestone phase list, not the trailing archive', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // Fixture: a v1.0 ACTIVE milestone with a phase list, followed by a shipped
  // v0.9 archive whose own `---` is the FILE's last `---`. The bug places the
  // new phase before that archive `---`; the fix scopes to v1.0's window.
  function writeArchiveRoadmap(dir, { singlePhase = false } = {}) {
    fs.writeFileSync(
      path.join(dir, '.planning', 'STATE.md'),
      'milestone: v1.0\ncurrent_phase: 2\n'
    );
    const phases = singlePhase
      ? '### Phase 1: Foundation\n**Goal:** setup\n'
      : '### Phase 1: Foundation\n**Goal:** setup\n\n### Phase 2: API\n**Goal:** build\n';
    fs.writeFileSync(
      path.join(dir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## v1.0: Active Milestone\n\n' +
        phases +
        '\n---\n\n## v0.9: Shipped Archive\n\n### Phase 0 (original scope): Bootstrap\n**Goal:** init\n\n#### Operator decisions\n- decided X\n\n---\n'
    );
  }

  test('row 1 — phase add lands in the active milestone, before the archive', () => {
    writeArchiveRoadmap(tmpDir);
    const result = runGsdTools('phase add New Feature', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const phase3 = roadmap.indexOf('### Phase 3: New Feature');
    const phase2 = roadmap.indexOf('### Phase 2: API');
    const archive = roadmap.indexOf('## v0.9: Shipped Archive');
    assert.notStrictEqual(phase3, -1, 'new phase entry should exist in the roadmap');
    assert.ok(phase2 > -1 && phase2 < phase3, `Phase 3 must come after Phase 2; got p2@${phase2} p3@${phase3}`);
    assert.ok(
      phase3 < archive,
      `#3163: Phase 3 must land INSIDE the active v1.0 milestone (before the v0.9 archive), not before the file's last \`---\`; got phase3@${phase3} archive@${archive}`
    );
  });

  test('row 2 — phase add-batch is also scoped to the active milestone', () => {
    writeArchiveRoadmap(tmpDir);
    const result = runGsdTools(
      ['phase', 'add-batch', '--descriptions', '["First Add","Second Add"]'],
      tmpDir
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const archive = roadmap.indexOf('## v0.9: Shipped Archive');
    for (const [num, title] of [['3', 'First Add'], ['4', 'Second Add']]) {
      const at = roadmap.indexOf(`### Phase ${num}: ${title}`);
      assert.notStrictEqual(at, -1, `Phase ${num} (${title}) should exist`);
      assert.ok(
        at < archive,
        `#3163: Phase ${num} must land before the archive; got @${at} archive@${archive}`
      );
    }
  });

  test('row 3 — no-milestone fallback keeps legacy insertion before the trailing ---', () => {
    // No STATE.md milestone field and no WIP marker → currentMilestoneRawRanges
    // returns null → the legacy whole-file lastIndexOf('\n---') path is used.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 1: Foundation\n**Goal:** setup\n\n---\n'
    );
    const result = runGsdTools('phase add Next Phase', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const phase2 = roadmap.indexOf('### Phase 2: Next Phase');
    const sep = roadmap.indexOf('\n---');
    assert.notStrictEqual(phase2, -1, 'Phase 2 should exist');
    assert.ok(
      phase2 < sep,
      `no-milestone fallback must preserve legacy placement (before the trailing ---); got phase2@${phase2} sep@${sep}`
    );
  });

  test('row 4 — single-phase milestone still scopes to the active window', () => {
    writeArchiveRoadmap(tmpDir, { singlePhase: true });
    const result = runGsdTools('phase add Second Phase', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const phase2 = roadmap.indexOf('### Phase 2: Second Phase');
    const archive = roadmap.indexOf('## v0.9: Shipped Archive');
    assert.notStrictEqual(phase2, -1, 'Phase 2 should exist');
    assert.ok(
      phase2 < archive,
      `Phase 2 must land inside the single-phase v1.0 window, before the archive; got @${phase2} archive@${archive}`
    );
  });
});

describe('phase add — orphan directory collision prevention (#2026)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('orphan directory with higher number than ROADMAP pushes maxPhase up', () => {
    // Orphan directory 05-orphan exists on disk but is NOT in ROADMAP.md
    const orphanDir = path.join(tmpDir, '.planning', 'phases', '05-orphan');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'SUMMARY.md'), 'existing work');

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '## Milestone v1',
        '### Phase 1: First phase',
        '**Plans:** 0 plans',
        '---',
      ].join('\n')
    );

    const result = runGsdTools('phase add dashboard', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // ROADMAP max is 1, but orphan 05-orphan means disk max is 5 → new phase = 6
    assert.strictEqual(output.phase_number, 6, 'should be phase 6 (orphan 05 pushes max to 5)');

    // The new directory must be 06-dashboard, not 02-dashboard
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '06-dashboard')),
      'new phase directory must be 06-dashboard, not collide with orphan 05-orphan'
    );

    // The orphan directory must be untouched
    assert.ok(
      fs.existsSync(path.join(orphanDir, 'SUMMARY.md')),
      'orphan directory content must be preserved (not overwritten)'
    );
  });

  test('orphan directories with 999.x prefix are skipped when calculating disk max', () => {
    // 999.x backlog orphans must not inflate the next sequential phase number
    const backlogOrphan = path.join(tmpDir, '.planning', 'phases', '999-backlog-stuff');
    fs.mkdirSync(backlogOrphan, { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '### Phase 1: Foundation',
        '**Plans:** 0 plans',
        '---',
      ].join('\n')
    );

    const result = runGsdTools('phase add new-feature', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // ROADMAP max is 1, disk orphan is 999 (backlog) → should be ignored → new phase = 2
    assert.strictEqual(output.phase_number, 2, 'backlog 999.x orphan must not inflate phase count');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-new-feature')),
      'new phase directory should be 02-new-feature'
    );
  });

  test('project_code prefix in orphan directory name is stripped before comparing', () => {
    // Orphan directory has project_code prefix e.g. CK-05-orphan
    const orphanDir = path.join(tmpDir, '.planning', 'phases', 'CK-05-old-feature');
    fs.mkdirSync(orphanDir, { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ project_code: 'CK' })
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '### Phase 1: Foundation',
        '**Plans:** 0 plans',
        '---',
      ].join('\n')
    );

    const result = runGsdTools('phase add new-feature', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // ROADMAP max is 1, disk has CK-05-old-feature → strip prefix → disk max is 5 → new phase = 6
    assert.strictEqual(output.phase_number, 6, 'project_code prefix must be stripped before disk max calculation');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', 'CK-06-new-feature')),
      'new phase directory must be CK-06-new-feature'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase add with project_code prefix
// ─────────────────────────────────────────────────────────────────────────────


describe('phase add with project_code', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('prefixes phase directory with project_code', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ project_code: 'CK' })
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n'
    );

    const result = runGsdTools('phase add User Dashboard', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, 2, 'should be phase 2');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', 'CK-02-user-dashboard')),
      'directory should have CK- prefix'
    );
  });

  test('no prefix when project_code is null', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ project_code: null })
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n'
    );

    const result = runGsdTools('phase add User Dashboard', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-user-dashboard')),
      'directory should have no prefix'
    );
  });

  test('find-phase resolves prefixed directories', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', 'CK-01-foundation');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan');

    const result = runGsdTools('find-phase 01', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'should find prefixed phase');
    assert.strictEqual(output.phase_number, '01', 'should extract numeric phase number');
  });

  test('phases list sorts prefixed directories correctly', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', 'CK-02-api'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', 'CK-01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', 'CK-03-ui'), { recursive: true });

    const result = runGsdTools('phases list', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.directories,
      ['CK-01-foundation', 'CK-02-api', 'CK-03-ui'],
      'prefixed phases should sort numerically'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// find-phase scalar counts (#3218, phase 8 of epic #3180 — ADR-3180 §7.5)
//
// Additive to `plans[]`/`summaries[]` (matrix A9): `plan_count`/`summary_count`
// mirror `roadmap.analyze`'s naming for the LIVE set (status:superseded
// excluded); `plan_count_all` is the PHYSICAL set — every canonically-named
// plan file on disk, status:superseded included — named to echo
// `scanPhasePlans`'s own `allPlanFiles` field so a reader can trace it back to
// its source. See 40-design.md's "Per-site set" table and Amendment 1.
// ─────────────────────────────────────────────────────────────────────────────

describe('find-phase scalar counts (#3218)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writePlan(phaseDir, n, { superseded = false } = {}) {
    const body = superseded
      ? ['---', 'status: superseded', '---', '', '# Plan (retired)', ''].join('\n')
      : ['# Plan', ''].join('\n');
    fs.writeFileSync(path.join(phaseDir, `03-${n}-PLAN.md`), body);
  }

  function writeSummary(phaseDir, n) {
    fs.writeFileSync(path.join(phaseDir, `03-${n}-SUMMARY.md`), '# Summary\n');
  }

  test('A1: happy path — 3 plans, 2 summaries, none superseded: live 3 / 2, physical 3', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01');
    writePlan(phaseDir, '02');
    writePlan(phaseDir, '03');
    writeSummary(phaseDir, '01');
    writeSummary(phaseDir, '02');

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.plan_count, 3);
    assert.strictEqual(output.summary_count, 2);
    assert.strictEqual(output.plan_count_all, 3);
  });

  test('A2 (#2349 case): all 3 plans status:superseded — live 0, physical 3', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01', { superseded: true });
    writePlan(phaseDir, '02', { superseded: true });
    writePlan(phaseDir, '03', { superseded: true });

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    // 0 live plans is a REAL answer here (every plan superseded), not "the
    // planner produced nothing" — that read is exactly what plan_count_all
    // exists to prevent at the sites that ask the disk-existence question.
    assert.strictEqual(output.plan_count, 0);
    assert.strictEqual(output.summary_count, 0);
    assert.strictEqual(output.plan_count_all, 3);
  });

  test('A3: 1 of 3 superseded — live 2, physical 3', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01');
    writePlan(phaseDir, '02');
    writePlan(phaseDir, '03', { superseded: true });

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.plan_count, 2);
    assert.strictEqual(output.plan_count_all, 3);
  });

  test('A6: zero plans — live 0, physical 0 (boundary)', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.plan_count, 0);
    assert.strictEqual(output.summary_count, 0);
    assert.strictEqual(output.plan_count_all, 0);
  });

  test('A7: phase directory absent — defined verdict, no crash, counts are null (not a fabricated 0)', () => {
    const result = runGsdTools('find-phase 99', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false);
    // null, not 0 — a fabricated 0 here would read identically to "phase
    // exists with zero plans" (A2/A6), which is a real, distinct answer.
    assert.strictEqual(output.plan_count, null);
    assert.strictEqual(output.summary_count, null);
    assert.strictEqual(output.plan_count_all, null);
  });

  // A8 (phase dir unreadable): NOT separately testable — cmdFindPhase's own
  // fs.readdirSync(phaseDir) throw is caught by the SAME per-searchDir
  // try/catch that produces the A7 not-found result (src/phase.cts, the loop
  // around scanPhasePlans), so an unreadable phase dir and a missing one are
  // indistinguishable at this seam and both land on the same `notFound`
  // object this A7 test already covers (counts null, not a fabricated 0 —
  // "surfaced, not silently 0"). Root-safe fs-failure injection would need
  // `mock.method` on `fs.readdirSync`, but that only affects the test's own
  // process, and `cmdFindPhase`'s output goes through `writeAllSync(1, ...)` —
  // this file's own `capturePhaseComplete` helper (above) documents why
  // intercepting fd 1 in-process is unsafe on the remote matrix, so this
  // command is only exercised via the real `runGsdTools` subprocess, which
  // cannot see an in-process fs mock. Same unreachable-path shape already
  // recorded for the #2648 plan-coverage gate's B1 case (see the NOTE above
  // `describe('phase complete plan-coverage gate (#2648)')`).

  test('A9 (regression): plans[]/summaries[] arrays are unchanged by the new scalars', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01');
    writeSummary(phaseDir, '01');

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.plans, ['03-01-PLAN.md']);
    assert.deepStrictEqual(output.summaries, ['03-01-SUMMARY.md']);
  });

  test('A10: live and physical counts are separately addressable — distinct keys, both present', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01', { superseded: true });

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.ok('plan_count' in output && 'plan_count_all' in output, 'both keys must be present');
    assert.notStrictEqual(output.plan_count, output.plan_count_all, 'must actually differ in this fixture');
    assert.strictEqual(output.plan_count, 0);
    assert.strictEqual(output.plan_count_all, 1);
  });

  // ── B: parity with the other owners of the same question ──────────────────

  test('B1/B2: find-phase counts equal scanPhasePlans().planFiles/allPlanFiles length for the same phase', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01');
    writePlan(phaseDir, '02', { superseded: true });

    const result = runGsdTools('find-phase 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);

    const planScanMod = require('../gsd-core/bin/lib/plan-scan.cjs');
    const scan = planScanMod.scanPhasePlans(phaseDir);
    assert.strictEqual(output.plan_count, scan.planFiles.length, 'B1: plan_count == planFiles.length');
    assert.strictEqual(output.plan_count_all, scan.allPlanFiles.length, 'B2: plan_count_all == allPlanFiles.length');
  });

  test('B3: find-phase plan_count agrees with roadmap.analyze plan_count for the same phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '- [ ] Phase 3: API', '', '### Phase 3: API', '**Goal:** Build API', '', '---', ''].join('\n'),
    );
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    writePlan(phaseDir, '01');
    writePlan(phaseDir, '02');

    const findResult = runGsdTools('find-phase 03', tmpDir);
    assert.ok(findResult.success, `find-phase failed: ${findResult.error}`);
    const findOutput = JSON.parse(findResult.output);

    const roadmapResult = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(roadmapResult.success, `roadmap.analyze failed: ${roadmapResult.error}`);
    const roadmapOutput = JSON.parse(roadmapResult.output);
    const phase3 = roadmapOutput.phases.find((p) => String(p.number) === '3' || p.number === 3);
    assert.ok(phase3, 'roadmap.analyze must report phase 3');
    assert.strictEqual(findOutput.plan_count, phase3.plan_count, 'find-phase and roadmap.analyze must agree');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase add touches only the block it inserts (#5113)
//
// `platformWriteSync` re-normalizes the WHOLE Markdown document on every write. For phase.add
// that meant an unrelated, pre-existing heading gained a blank line (a `**UI hint**: yes` line
// directly above a `### Phase` heading), and a CRLF roadmap was rewritten LF. The command's
// contract is the inserted block and nothing else.
// ─────────────────────────────────────────────────────────────────────────────

describe('phase add / add-batch leave the rest of ROADMAP.md byte-identical (#5113)', () => {
  let tmp;
  beforeEach(() => { tmp = createTempProject(); });
  afterEach(() => { cleanup(tmp); });

  const ROADMAP = [
    '# Roadmap v1.0',
    '',
    '### Phase 1: Foundation',
    '**Goal:** Setup',
    '**UI hint**: yes',
    '### Phase 2: Interface',
    '**Goal:** Build it',
    '',
    '---',
    '',
  ].join('\n');

  /** The ROADMAP with the inserted `### Phase N:` blocks cut out, to compare with the original. */
  function withoutInsertedBlocks(text, firstNew) {
    const lines = text.split('\n');
    const out = [];
    let skipping = false;
    for (const line of lines) {
      if (new RegExp(`^### Phase (${firstNew.join('|')}):`).test(line)) skipping = true;
      else if (skipping && (/^---$/.test(line) || /^### /.test(line))) skipping = false;
      if (!skipping) out.push(line);
    }
    return out.join('\n');
  }

  test('a heading that sits directly under a field line does not gain a blank line', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), ROADMAP);
    const result = runGsdTools('phase add Third Thing', tmp);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(after.includes('**UI hint**: yes\n### Phase 2: Interface\n'), 'the pre-existing heading spacing must be left as written');
    assert.ok(after.includes('### Phase 1: Foundation\n**Goal:** Setup\n'), 'a heading directly followed by text must stay that way');
    assert.ok(after.includes('### Phase 3: Third Thing'), 'the new phase is still inserted');
    assert.strictEqual(withoutInsertedBlocks(after, ['3']).replace(/\n{2,}---/, '\n---'), ROADMAP.replace(/\n{2,}---/, '\n---'));
  });

  test('the inserted block itself is still well-formed Markdown', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), ROADMAP);
    runGsdTools('phase add Third Thing', tmp);
    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.match(after, /\n\n### Phase 3: Third Thing\n\n\*\*Goal:\*\*/, 'a blank line before the heading and one after it');
    assert.ok(!after.slice(after.indexOf('### Phase 3')).includes('\n\n\n'), 'no run of blank lines');
    assert.ok(after.endsWith('\n') && !after.endsWith('\n\n'), 'exactly one trailing newline');
  });

  test('add-batch leaves the rest of the document alone too', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), ROADMAP);
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '["Alpha","Beta"]'], tmp);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(after.includes('**UI hint**: yes\n### Phase 2: Interface\n'));
    assert.ok(after.includes('### Phase 3: Alpha') && after.includes('### Phase 4: Beta'));
  });

  test('a CRLF roadmap is not rewritten to LF', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), ROADMAP.replace(/\n/g, '\r\n'));
    const result = runGsdTools('phase add Third Thing', tmp);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(after.includes('### Phase 3: Third Thing'));
    assert.ok(!after.split('\r\n').join('').includes('\n'), 'every line ending, including the inserted block, stays CRLF');
  });

  test('Depends on names a phase the roadmap has, or Nothing for the first phase', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap v1.0\n');
    assert.ok(runGsdTools('phase add First', tmp).success);
    assert.match(fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8'), /\*\*Depends on:\*\* Nothing/);
  });

  test('a gap in the roadmap numbering depends on the nearest phase that exists', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap v1.0\n\n### Phase 1: One\n**Goal:** a\n\n### Phase 5: Five\n**Goal:** b\n\n---\n');
    assert.ok(runGsdTools('phase add Six', tmp).success);
    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.match(after, /### Phase 6: Six[\s\S]*?\*\*Depends on:\*\* Phase 5\b/);
  });

  test('a number held only by an on-disk directory is not named as the dependency', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap v1.0\n\n### Phase 1: One\n**Goal:** a\n\n---\n');
    fs.mkdirSync(path.join(tmp, '.planning', 'phases', '02-orphan'), { recursive: true });
    const result = runGsdTools('phase add Next', tmp);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).phase_number, 3);
    const after = fs.readFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.match(after, /### Phase 3: Next[\s\S]*?\*\*Depends on:\*\* Phase 1\b/, 'Phase 2 has a directory but no roadmap section');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase add-batch command (#2165)
// ─────────────────────────────────────────────────────────────────────────────

describe('phase add-batch command (#2165)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap v1.0',
        '',
        '### Phase 1: Foundation',
        '**Goal:** Setup',
        '',
        '---',
        '',
      ].join('\n')
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('adds multiple phases with sequential numbers in a single call', () => {
    // Use array form to avoid shell quoting issues with JSON args
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '["Alpha","Beta","Gamma"]'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.count, 3, 'should report 3 phases added');
    assert.strictEqual(output.phases[0].phase_number, 2);
    assert.strictEqual(output.phases[1].phase_number, 3);
    assert.strictEqual(output.phases[2].phase_number, 4);

    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-alpha')), '02-alpha dir must exist');
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-beta')), '03-beta dir must exist');
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '04-gamma')), '04-gamma dir must exist');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('### Phase 2: Alpha'), 'roadmap should include Phase 2');
    assert.ok(roadmap.includes('### Phase 3: Beta'), 'roadmap should include Phase 3');
    assert.ok(roadmap.includes('### Phase 4: Gamma'), 'roadmap should include Phase 4');
  });

  // Phase 6 (#5007): cmdPhaseAddBatch's header-counting regex migrated onto
  // buildPhaseHeadingScanRegex (LABEL_ONLY, no convention argument) — a
  // bracket-tagged header must stay invisible to the max-phase scan before
  // and after, same parity guarantee as cmdPhaseAdd's identical regex.
  test('#5007: a bracket-tagged header is not counted by add-batch (LABEL_ONLY parity)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap v1.0',
        '',
        '### Phase 1: Foundation',
        '**Goal:** Setup',
        '',
        '### [GSD.09] Phase 9: Bracket-tagged',
        '**Goal:** Later work',
        '',
        '---',
        '',
      ].join('\n')
    );
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '["Next Thing"]'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phases[0].phase_number,
      2,
      'bracket-tagged Phase 9 is invisible to the counter (max seen is untagged Phase 1) — next is 2',
    );
  });

  test('no duplicate phase numbers when multiple add-batch calls are made sequentially', () => {
    // Regression for #2165: parallel `phase add` invocations produced duplicates
    // because each read disk state before any write landed. add-batch serializes
    // the entire batch under a single lock so the next call sees the updated state.
    const r1 = runGsdTools(['phase', 'add-batch', '--descriptions', '["Wave-One-A","Wave-One-B"]'], tmpDir);
    assert.ok(r1.success, `First batch failed: ${r1.error}`);

    const r2 = runGsdTools(['phase', 'add-batch', '--descriptions', '["Wave-Two-A","Wave-Two-B"]'], tmpDir);
    assert.ok(r2.success, `Second batch failed: ${r2.error}`);

    const out1 = JSON.parse(r1.output);
    const out2 = JSON.parse(r2.output);
    const allNums = [...out1.phases, ...out2.phases].map(p => p.phase_number);
    const unique = new Set(allNums);
    assert.strictEqual(unique.size, allNums.length, `Duplicate phase numbers detected: ${allNums}`);

    // Directories must all exist and be unique
    const dirs = fs.readdirSync(path.join(tmpDir, '.planning', 'phases'));
    assert.strictEqual(dirs.length, 4, `Expected 4 phase dirs, got: ${dirs}`);
  });

  test('each phase directory contains a .gitkeep file', () => {
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '["Setup","Build"]'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-setup', '.gitkeep')),
      '.gitkeep must exist in 02-setup'
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-build', '.gitkeep')),
      '.gitkeep must exist in 03-build'
    );
  });

  test('returns error for empty descriptions array', () => {
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '[]'], tmpDir);
    assert.ok(!result.success, 'should fail on empty array');
  });

  test('returns error when --descriptions JSON is not an array', () => {
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '{"one":"Alpha"}'], tmpDir);
    assert.ok(!result.success, 'should fail on non-array JSON');
    assert.match(result.error, /--descriptions must be a JSON array/);
  });

  test('returns error when --descriptions is missing its JSON value', () => {
    const missing = runGsdTools(['phase', 'add-batch', '--descriptions'], tmpDir);
    assert.ok(!missing.success, 'should fail on dangling --descriptions');
    assert.match(missing.error, /--descriptions must be a JSON array/);

    const flagValue = runGsdTools(['phase', 'add-batch', '--descriptions', '--raw'], tmpDir);
    assert.ok(!flagValue.success, 'should fail when --descriptions value is another flag');
    assert.match(flagValue.error, /--descriptions must be a JSON array/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase insert command
// ─────────────────────────────────────────────────────────────────────────────


describe('phase insert command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('inserts decimal phase after target', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: API
**Goal:** Build API
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });

    const result = runGsdTools('phase insert 1 Fix Critical Bug', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '01.1', 'should be 01.1');
    assert.strictEqual(output.after_phase, '1');

    // Verify directory
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '01.1-fix-critical-bug')),
      'decimal phase directory should be created'
    );

    // Verify ROADMAP
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('Phase 01.1: Fix Critical Bug (INSERTED)'), 'roadmap should include inserted phase');
  });

  test('increments decimal when siblings exist', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: API
**Goal:** Build API
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01.1-hotfix'), { recursive: true });

    const result = runGsdTools('phase insert 1 Another Fix', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '01.2', 'should be 01.2');
  });

  test('rejects missing phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: Test\n**Goal:** Test\n`
    );

    const result = runGsdTools('phase insert 99 Fix Something', tmpDir);
    assert.ok(!result.success, 'should fail for missing phase');
    assert.ok(result.error.includes('not found'), 'error mentions not found');
  });

  test('handles padding mismatch between input and roadmap', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Phase 09.05: Existing Decimal Phase
**Goal:** Test padding

## Phase 09.1: Next Phase
**Goal:** Test
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '09.05-existing'), { recursive: true });

    // Pass unpadded "9.05" but roadmap has "09.05"
    const result = runGsdTools('phase insert 9.05 Padding Test', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.after_phase, '9.05');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('(INSERTED)'), 'roadmap should include inserted phase');
  });

  test('phase insert includes **Requirements**: TBD in new ROADMAP entry', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 2: API\n**Goal:** Build API\n`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });

    const result = runGsdTools('phase insert 1 Fix Critical Bug', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('**Requirements**: TBD'), 'inserted phase entry should include Requirements TBD');
  });

  test('reports actionable error for summary-only placeholder phase without detail section (#3098)', () => {
    // #3098: a hybrid ROADMAP that has heading-style phases for some phases
    // but only a bullet summary entry for phase 5 (the detail section is
    // missing).  Insert must fail with "missing a detail section" rather than
    // silently inserting in bullet-style — because the surrounding ROADMAP
    // uses headings, so the absent `### Phase 5:` is a genuine omission.
    // (Compare with the #3815 case below: a purely bullet-style ROADMAP that
    // has NO heading-style phases at all is valid and insert should succeed.)
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 4: Foundation\n**Goal:** Setup\n\n- [ ] **Phase 5: Placeholder**\n`
    );

    const result = runGsdTools('phase insert 5 Hotfix', tmpDir);
    assert.ok(!result.success, 'should fail when phase is summary-only placeholder in a heading-style ROADMAP');
    assert.ok(result.error.includes('missing a detail section'));
  });

  test('phase insert rejects unsupported --dry-run flag explicitly (#3098)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n`
    );

    const result = runGsdTools('phase insert 1 Hotfix --dry-run', tmpDir);
    assert.ok(!result.success, 'phase insert should reject unsupported --dry-run');
    assert.ok(result.error.includes('does not support --dry-run'));
  });

  test('handles #### heading depth from multi-milestone roadmaps', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### v1.1 Milestone

#### Phase 5: Feature Work
**Goal:** Build features

#### Phase 6: Polish
**Goal:** Polish
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '05-feature-work'), { recursive: true });

    const result = runGsdTools('phase insert 5 Hotfix', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '05.1');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('Phase 05.1: Hotfix (INSERTED)'), 'roadmap should include inserted phase');
  });

  // Phase 6 (#5007): cmdPhaseInsert's targetPattern/anyHeadingPattern/
  // headerPattern migrated off their hand-rolled `#{2,4}\s*Phase\s+` literals
  // onto buildPhaseHeadingRegex (tokenize-first) and phaseHeadingPrefixSrcFor
  // compositions, threading resolvePhaseIdConvention so a bracket-convention
  // repo's `[CODE.MM] Phase N:` heading is now found by target/header lookup
  // — matching the widening the design doc / test matrix call for on this
  // pair, unlike the "counter" sites (collectSiblingWorktreePhaseNums,
  // cmdPhaseAdd/-Batch) which deliberately stay non-widened.
  //
  // #4304 (ADR-612 PR-4): bracket insert now emits the canonical bracket
  // identity and refuses without a resolvable active milestone, so the
  // fixture carries a milestone heading and STATE.md milestone, and the
  // expectations take the bracket spelling (`01.01`). The #5007 point is
  // asserted unchanged: the bracket-tagged target and the next bracket-tagged
  // heading are both recognized, so the entry lands directly after the target.
  test('#5007: finds and inserts after a bracket-tagged target heading under the bracket convention', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ phase_id_convention: 'bracket', project_code: 'GSD' }),
    );
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## [GSD.01] v1.0 Foundation

### [GSD.01] Phase 1: Foundation
**Goal:** Setup

### [GSD.01] Phase 2: API
**Goal:** Build API
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', 'GSD.01-01-foundation'), { recursive: true });

    const result = runGsdTools('phase insert 1 Fix Critical Bug', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '01.01', 'should be 01.01');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes('### [GSD.01] 01.01: Fix Critical Bug (INSERTED)'),
      'roadmap should include inserted phase',
    );
    assert.ok(
      roadmap.indexOf('[GSD.01] Phase 1') < roadmap.indexOf('[GSD.01] 01.01'),
      'inserted phase must follow the bracket-tagged target header',
    );
    // The neighboring next-phase-boundary regex (a few lines below
    // headerPattern, NOT one of the 11 originally-marked sites but the same
    // defect class) is now also convention-aware, so the inserted entry must
    // land directly after the target section — not fall through to
    // end-of-file because `[GSD.01] Phase 2:` was unrecognized as a boundary.
    assert.ok(
      roadmap.indexOf('[GSD.01] 01.01') < roadmap.indexOf('[GSD.01] Phase 2'),
      'inserted phase must land between the bracket-tagged target header and the next phase, not at the end of the document',
    );
  });

  // Phase 6 (#5007) test matrix: anyHeadingPattern ("does ANY phase heading
  // exist") boundary cases — zero headings (bullet-style-only doc) and one
  // heading present.
  test('#5007: zero headings — a purely bullet-style ROADMAP inserts a bullet, not a section', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Foundation**
- [ ] **Phase 2: API**
`
    );
    const result = runGsdTools('phase insert 1 Fix Critical Bug', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      /- \[ \] \*?\*?Phase 01\.1: Fix Critical Bug\*?\*?/.test(roadmap),
      'no section headings exist anywhere, so anyHeadingPattern is false and insert takes the bullet-style path',
    );
    assert.ok(!roadmap.includes('### Phase 01.1'), 'must not create a section heading in a bullet-only doc');
  });

  test('#5007: one heading present forces the heading-style path even when a bullet also matches', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Foundation**

### Phase 1: Foundation
**Goal:** Setup
`
    );
    const result = runGsdTools('phase insert 1 Fix Critical Bug', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes('### Phase 01.1: Fix Critical Bug (INSERTED)'),
      'a real heading exists (anyHeadingPattern is true), so insert takes the heading-style section path, not the bullet path',
    );
  });

  // #4569: cmdPhaseInsert's decimal allocation must count an existing decimal
  // regardless of WHICH of the three representations (on-disk directory,
  // `### Phase N.M:` heading, `- [ ] Phase N.M:` checklist bullet) carries it —
  // via the shared scanExistingDecimalPhaseNumbers helper.
  test('#4569 core regression: does not reallocate a decimal that exists only as a roadmap checklist bullet', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup

- [ ] Phase 3.1: Something
`
    );

    const result = runGsdTools('phase insert 3 New Thing', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '03.2', 'checklist-only 3.1 must not be reallocated as 03.1');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03.2-new-thing')),
      'new decimal phase directory should be 03.2, not a collision with the checklist-only 03.1'
    );
  });

  test('#4569 independence check: a decimal present in heading, checklist, and on-disk directory simultaneously is counted once', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup

### Phase 3.1: Existing Decimal
**Goal:** Test

- [ ] Phase 3.1: Existing Decimal
`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03.1-existing-decimal'), { recursive: true });

    const result = runGsdTools('phase insert 3 New Thing', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      '03.2',
      'triple-represented 03.1 must count once, not skip ahead or collide'
    );
  });

  test('#4569 negative-space: a checklist bullet for an unrelated phase family does not pollute this phase\'s decimal allocation', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup

### Phase 13: Unrelated
**Goal:** Unrelated

- [ ] Phase 13.2: Unrelated Decimal
`
    );

    const result = runGsdTools('phase insert 3 New Thing', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      '03.1',
      'phase 13\'s checklist decimal must not cross-pollute phase 3\'s allocation'
    );
  });

  test('#4569: --sibling flag inserts a sibling of a decimal phase via the real CLI', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup

### Phase 3.2: Existing Decimal
**Goal:** Test
`
    );
    const result = runGsdTools('phase insert 3.2 New Thing --sibling', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '03.3', 'sibling allocation must join phase 3\'s level, not nest under 3.2');
  });

  test('#4569: --sibling flag falls back to nested allocation when afterPhase has no decimal segment', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 3: Something
**Goal:** Setup
`
    );
    const result = runGsdTools('phase insert 3 New --sibling', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, '03.1', '--sibling on a top-level phase must fall back to nested allocation');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase remove command
// ─────────────────────────────────────────────────────────────────────────────


describe('phase remove command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // fast-check property (CLAUDE.md RULESET.TESTS.property-based-testing):
  // the renumber rewrite (phase.cts's migrated `(prefix)(TOKEN)(suffix)`
  // regex) must round-trip every heading UNRELATED to the removed phase
  // byte-for-byte — headings before the removed number stay untouched, and
  // headings after it are decremented by exactly one with prefix/suffix text
  // preserved verbatim. Re-removing an already-renumbered phase (idempotence)
  // is exercised by asserting the post-removal sequence is a single
  // contiguous 1..N-1 run with no gaps and no duplicate numbers.
  test('#5007 property: renumber round-trips unrelated headings unchanged and decrements the rest exactly once', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 8 }).chain((totalPhases) =>
          fc.record({
            totalPhases: fc.constant(totalPhases),
            target: fc.integer({ min: 1, max: totalPhases }),
          }),
        ),
        ({ totalPhases, target }) => {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5007-renumber-fc-'));
          try {
            fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true });
            const lines = ['# Roadmap', ''];
            for (let i = 1; i <= totalPhases; i++) {
              lines.push(`### Phase ${i}: Title${i}`, '**Goal:** Work', '');
              fs.mkdirSync(path.join(dir, '.planning', 'phases', `${String(i).padStart(2, '0')}-title${i}`), { recursive: true });
            }
            fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), lines.join('\n'));

            const result = runGsdTools(`phase remove ${target} --force`, dir);
            if (!result.success) return false;
            const roadmap = fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf-8');

            // Headings before the target are byte-identical, untouched.
            for (let i = 1; i < target; i++) {
              if (!roadmap.includes(`### Phase ${i}: Title${i}`)) return false;
            }
            // Headings after the target are decremented by exactly one, title
            // text preserved verbatim.
            for (let i = target + 1; i <= totalPhases; i++) {
              if (!roadmap.includes(`### Phase ${i - 1}: Title${i}`)) return false;
            }
            // The removed phase's own title is gone entirely.
            if (roadmap.includes(`Title${target}`)) return false;
            // No duplicate phase numbers and no gaps: exactly totalPhases-1
            // contiguous headings numbered 1..totalPhases-1.
            const nums = [...roadmap.matchAll(/^### Phase (\d+): /gm)].map((m) => parseInt(m[1], 10));
            const expected = Array.from({ length: totalPhases - 1 }, (_, i) => i + 1);
            if (new Set(nums).size !== nums.length) return false;
            return JSON.stringify([...nums].sort((a, b) => a - b)) === JSON.stringify(expected);
          } finally {
            cleanup(dir);
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  test('removes phase directory and renumbers subsequent', () => {
    // Setup 3 phases
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup
**Depends on:** Nothing

### Phase 2: Auth
**Goal:** Authentication
**Depends on:** Phase 1

### Phase 3: Features
**Goal:** Core features
**Depends on:** Phase 2
`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    const p2 = path.join(tmpDir, '.planning', 'phases', '02-auth');
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p2, '02-01-PLAN.md'), '# Plan');
    const p3 = path.join(tmpDir, '.planning', 'phases', '03-features');
    fs.mkdirSync(p3, { recursive: true });
    fs.writeFileSync(path.join(p3, '03-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p3, '03-02-PLAN.md'), '# Plan 2');

    // Remove phase 2
    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.removed, '2');
    assert.strictEqual(output.directory_deleted, '02-auth');

    // Phase 3 should be renumbered to 02
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-features')),
      'phase 3 should be renumbered to 02-features'
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-features')),
      'old 03-features should not exist'
    );

    // Files inside should be renamed
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-features', '02-01-PLAN.md')),
      'plan file should be renumbered to 02-01'
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-features', '02-02-PLAN.md')),
      'plan 2 should be renumbered to 02-02'
    );

    // ROADMAP should be updated
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('Phase 2: Auth'), 'removed phase should not be in roadmap');
    assert.ok(roadmap.includes('Phase 2: Features'), 'phase 3 should be renumbered to 2');
  });

  // WARNING-3 (#3511 review): renameIntegerPhases renames a phase directory
  // whose leading number is UNPADDED (dir regex accepts bare `\d+`), but
  // renamed its artifact files only against the 2-PADDED prefix, so an
  // unpadded-numbered artifact desynced from its now-renamed directory and
  // the phase read `missing` afterward.
  test('#3511 WARNING-3: renames an unpadded-numbered artifact alongside its unpadded dir', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: A\n**Goal:** A\n### Phase 9: B\n**Goal:** B\n`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    const p9 = path.join(tmpDir, '.planning', 'phases', '9-slug');
    fs.mkdirSync(p9, { recursive: true });
    // Unpadded artifact filename, paired with the unpadded dir number.
    fs.writeFileSync(path.join(p9, '9-VERIFICATION.md'), '---\nstatus: passed\n---\n\nVerified OK.');

    const result = runGsdTools('phase remove 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const newDir = path.join(tmpDir, '.planning', 'phases', '08-slug');
    assert.ok(fs.existsSync(newDir), 'phase 9 should be renumbered to 08-slug');
    assert.ok(
      fs.existsSync(path.join(newDir, '08-VERIFICATION.md')),
      'the unpadded 9-VERIFICATION.md should be renamed to 08-VERIFICATION.md alongside the dir'
    );
    assert.ok(
      !fs.existsSync(path.join(newDir, '9-VERIFICATION.md')),
      'the stale unpadded-prefix file should no longer exist'
    );

    const findResult = runGsdTools('find-phase 8', tmpDir);
    assert.ok(findResult.success, `find-phase failed: ${findResult.error}`);
    const findOutput = JSON.parse(findResult.output);
    assert.strictEqual(findOutput.found, true, 'renumbered phase 8 should resolve');
  });

  // #3511 BLOCKER-2 follow-up (security-review regression): the collision
  // guard added to stop the original overwrite-and-lose-data bug (BLOCKER-1)
  // introduced a NEW wrong-answer regression — skipping the rename let a
  // STRAY cross-phase file outrank the phase's own report at the canonical
  // name. Phase 9's directory holds its OWN `09-VERIFICATION.md` (gaps_found)
  // and a stray `08-VERIFICATION.md` (passed) that actually belongs to phase
  // 8. Removing phase 8 renumbers phase 9 -> phase 8 and must displace the
  // stray (never overwrite it, never let it win) so the phase's own report
  // lands at the canonical name.
  test('#3511 BLOCKER-2 follow-up: collision displaces the occupying file instead of skip-or-overwrite', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 8: A\n**Goal:** A\n### Phase 9: B\n**Goal:** B\n`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '08-a'), { recursive: true });
    const p9 = path.join(tmpDir, '.planning', 'phases', '09-foo');
    fs.mkdirSync(p9, { recursive: true });
    // The phase's OWN report.
    fs.writeFileSync(
      path.join(p9, '09-VERIFICATION.md'),
      '---\nstatus: gaps_found\n---\n\nOwn report for phase 9.'
    );
    // A STRAY report belonging to phase 8, sitting inside phase 9's directory.
    fs.writeFileSync(
      path.join(p9, '08-VERIFICATION.md'),
      '---\nstatus: passed\n---\n\nStray report belonging to phase 8.'
    );

    const result = runGsdTools('phase remove 8', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);

    const newDir = path.join(tmpDir, '.planning', 'phases', '08-foo');
    assert.ok(fs.existsSync(newDir), 'phase 9 should be renumbered to 08-foo');

    // (a) no file is lost — both original contents still exist on disk.
    const canonicalPath = path.join(newDir, '08-VERIFICATION.md');
    const displacedPath = path.join(newDir, '08-VERIFICATION.md.orphaned');
    assert.ok(fs.existsSync(canonicalPath), 'canonical 08-VERIFICATION.md must exist');
    assert.ok(fs.existsSync(displacedPath), 'the displaced stray file must still exist on disk');
    const canonical = fs.readFileSync(canonicalPath, 'utf-8');
    const displaced = fs.readFileSync(displacedPath, 'utf-8');
    assert.ok(
      displaced.includes('Stray report belonging to phase 8'),
      'displaced file must retain the stray content'
    );

    // (b) 08-VERIFICATION.md in the renamed dir is the phase's OWN former
    // 09-VERIFICATION.md — assert on its body/status, not just its name.
    assert.ok(
      canonical.includes('status: gaps_found'),
      `canonical 08-VERIFICATION.md must be the phase's own report (gaps_found), ` +
      `not the stray (passed). Got: ${canonical}`
    );
    assert.ok(
      canonical.includes('Own report for phase 9'),
      'canonical file body must be the phase\'s own former 09-VERIFICATION.md content'
    );
    assert.ok(
      !fs.existsSync(path.join(newDir, '09-VERIFICATION.md')),
      'the stale 09-VERIFICATION.md name should no longer exist'
    );

    // (c) the displacement is reported in the command output.
    assert.ok(
      Array.isArray(output.renamed_file_collisions),
      'renamed_file_collisions must be present in the output'
    );
    const entry = output.renamed_file_collisions.find((c) => c.to === '08-VERIFICATION.md');
    assert.ok(
      entry,
      `expected a collision entry for 08-VERIFICATION.md, got: ${JSON.stringify(output.renamed_file_collisions)}`
    );
    assert.strictEqual(entry.from, '09-VERIFICATION.md');
    assert.strictEqual(entry.displaced_to, '08-VERIFICATION.md.orphaned');
  });

  test('rejects removal of phase with summaries unless --force', () => {
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: Test\n**Goal:** Test\n`
    );

    // Should fail without --force
    const result = runGsdTools('phase remove 1', tmpDir);
    assert.ok(!result.success, 'should fail without --force');
    assert.ok(result.error.includes('executed plan'), 'error mentions executed plans');

    // Should succeed with --force
    const forceResult = runGsdTools('phase remove 1 --force', tmpDir);
    assert.ok(forceResult.success, `Force remove failed: ${forceResult.error}`);
  });

  test('bug-3409: supports --force before phase id', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: A\n**Goal:** A\n### Phase 2: B\n**Goal:** B\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 1\n**Total Phases:** 2\n`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-b'), { recursive: true });

    const result = runGsdTools('phase remove --force 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.removed, '2');
    assert.strictEqual(output.directory_deleted, '02-b');
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-b')));

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('**Total Phases:** 1'), 'total phases should be decremented after real removal');
  });

  test('removes decimal phase and renumbers siblings', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 6: Main\n**Goal:** Main\n### Phase 6.1: Fix A\n**Goal:** Fix A\n### Phase 6.2: Fix B\n**Goal:** Fix B\n### Phase 6.3: Fix C\n**Goal:** Fix C\n`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-main'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.1-fix-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.2-fix-b'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06.3-fix-c'), { recursive: true });

    const result = runGsdTools('phase remove 6.2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // 06.3 should become 06.2
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '06.2-fix-c')),
      '06.3 should be renumbered to 06.2'
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '06.3-fix-c')),
      'old 06.3 should not exist'
    );
  });

  test('updates STATE.md phase count', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: A\n**Goal:** A\n### Phase 2: B\n**Goal:** B\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 1\n**Total Phases:** 2\n`
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-b'), { recursive: true });

    runGsdTools('phase remove 2', tmpDir);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('**Total Phases:** 1'), 'total phases should be decremented');
  });

  test('bug-2434: integer phase remove does not rename 999.x backlog directory', () => {
    // Setup: an active integer phase 4 and a backlog phase 999.1
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: Auth
**Goal:** Authentication

### Phase 3: Features
**Goal:** Core features

### Phase 4: Extras
**Goal:** Extra stuff

### Phase 999.1: Backlog item
**Goal:** Parked backlog task
`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '04-extras'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '999.1-backlog-item'), { recursive: true });

    const result = runGsdTools('phase remove 4', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // Backlog directory must remain at 999.1, not be decremented to 998.1
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '999.1-backlog-item')),
      'backlog directory 999.1-backlog-item must not be renamed'
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '998.1-backlog-item')),
      'backlog directory must not be incorrectly renamed to 998.1'
    );
  });

  test('bug-16: integer phase remove renumbers canonical phases above 999 while preserving 999.x backlog', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1199: Baseline
**Goal:** Before removal
Plans:
- [x] 1199-01-PLAN.md

### Phase 1200: Remove Me
**Goal:** Target phase
Plans:
- [ ] 1200-01-PLAN.md

### Phase 1201: Follow Up A
**Goal:** First phase after target
**Depends on:** Phase 1200
Plans:
- [ ] 1201-01-PLAN.md

### Phase 1202: Follow Up B
**Goal:** Second phase after target
**Depends on:** Phase 1201
Plans:
- [ ] 1202-01-PLAN.md

### Phase 999.1: Backlog Item
**Goal:** Parked backlog item
`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '1199-baseline'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '1200-remove-me'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '1201-follow-up-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '1202-follow-up-b'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '999.1-backlog-item'), { recursive: true });

    const result = runGsdTools('phase remove 1200', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // On-disk phase directories should be decremented by one above removedInt.
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '1200-follow-up-a')),
      '1201-follow-up-a should be renamed to 1200-follow-up-a',
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '1201-follow-up-b')),
      '1202-follow-up-b should be renamed to 1201-follow-up-b',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '1201-follow-up-a')),
      'old 1201-follow-up-a directory should not remain',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '1202-follow-up-b')),
      'old 1202-follow-up-b directory should not remain',
    );

    // Backlog 999.x must remain untouched.
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '999.1-backlog-item')),
      'backlog directory 999.1-backlog-item must not be renamed',
    );

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('### Phase 1200: Remove Me'), 'removed phase 1200 section must be gone');
    assert.ok(roadmap.includes('### Phase 1200: Follow Up A'), 'phase 1201 should be renumbered to 1200');
    assert.ok(roadmap.includes('### Phase 1201: Follow Up B'), 'phase 1202 should be renumbered to 1201');
    assert.ok(!roadmap.includes('### Phase 1202: Follow Up B'), 'old phase 1202 heading must not remain');
    assert.ok(roadmap.includes('**Depends on:** Phase 1200'), 'depends-on reference above removed phase should be decremented');
    assert.ok(roadmap.includes('### Phase 999.1: Backlog Item'), 'backlog phase 999.1 heading must not be renumbered');
  });

  test('bug-2435: integer phase remove does not corrupt YYYY-MM-DD dates in ROADMAP.md', () => {
    // Setup: removing phase 4 from a roadmap containing 2026-04-14 date strings
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup
**Completed:** 2026-01-15

### Phase 2: Auth
**Goal:** Authentication
**Completed:** 2026-02-20

### Phase 3: Features
**Goal:** Core features
**Completed:** 2026-04-14

### Phase 4: Extras
**Goal:** Extra stuff

### Phase 5: Final
**Goal:** Final phase
`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '04-extras'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '05-final'), { recursive: true });

    const result = runGsdTools('phase remove 4', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Dates must be preserved exactly
    assert.ok(roadmap.includes('2026-01-15'), 'date 2026-01-15 must not be corrupted');
    assert.ok(roadmap.includes('2026-02-20'), 'date 2026-02-20 must not be corrupted');
    assert.ok(roadmap.includes('2026-04-14'), 'date 2026-04-14 must not be corrupted');

    // Phase 5 should be renumbered to 4
    assert.ok(roadmap.includes('Phase 4: Final'), 'Phase 5 should be renumbered to Phase 4');
  });

  test('bug-2435: integer phase remove does not corrupt date whose month matches removed phase number', () => {
    // Setup: removing phase 4 from a roadmap containing 2026-05-14
    // When renumbering phase 5→4, the regex must not replace "05-14" in the date "2026-05-14"
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup
**Completed:** 2026-01-15

### Phase 2: Auth
**Goal:** Authentication
**Completed:** 2026-02-20

### Phase 3: Features
**Goal:** Core features
**Completed:** 2026-03-10

### Phase 4: Extras
**Goal:** Extra stuff

### Phase 5: Final
**Goal:** Final phase
**Due:** 2026-05-14
`
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '04-extras'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '05-final'), { recursive: true });

    const result = runGsdTools('phase remove 4', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Date "2026-05-14" must not be corrupted to "2026-04-14" when phase 5 is renumbered to 4
    assert.ok(roadmap.includes('2026-05-14'), 'date 2026-05-14 must not be corrupted when renumbering phase 5→4');
    assert.ok(!roadmap.includes('2026-04-14'), 'date must not be incorrectly mutated to 2026-04-14');

    // Phase 5 should be renumbered to 4
    assert.ok(roadmap.includes('Phase 4: Final'), 'Phase 5 should be renumbered to Phase 4');
  });

  test('bug-3355: integer phase remove renumbers roadmap once without collapsing later phases', () => {
    const lines = ['# Roadmap', '', '## Progress', '', '| Phase | Plans | Status | Notes |', '|---|---:|---|---|'];
    for (let n = 26; n <= 35; n++) {
      lines.push(`| ${n}. Phase ${n} | 0/1 | Planned | - |`);
    }
    lines.push('');
	    for (let n = 26; n <= 35; n++) {
	      lines.push(`### Phase ${n}: Phase ${n}`);
	      lines.push(`#### Phase ${n}.1: Phase ${n}.1 follow-up`);
	      lines.push(`**Goal:** Build phase ${n}`);
	      lines.push(n % 2 === 0 ? `**Depends on**: Phase ${n - 1}` : `**Depends on:** Phase ${n - 1}`);
	      lines.push(`Plans: ${String(n).padStart(2, '0')}-01-PLAN.md`);
	      lines.push('');

      const phaseDir = path.join(tmpDir, '.planning', 'phases', `${String(n).padStart(2, '0')}-phase-${n}`);
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, `${String(n).padStart(2, '0')}-01-PLAN.md`), '# Plan');
    }
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), lines.join('\n'));

    const result = runGsdTools('phase remove 27 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal((roadmap.match(/\|\s*27\.\s/g) || []).length, 1, 'progress row 27 appears once');
    assert.equal((roadmap.match(/\|\s*28\.\s/g) || []).length, 1, 'progress row 28 appears once');
    assert.equal((roadmap.match(/\|\s*34\.\s/g) || []).length, 1, 'progress row 34 appears once');
    assert.equal((roadmap.match(/\|\s*35\.\s/g) || []).length, 0, 'old progress row 35 removed by renumber');
	    assert.equal((roadmap.match(/^### Phase 27:/gm) || []).length, 1, 'heading 27 appears once');
	    assert.equal((roadmap.match(/^### Phase 34:/gm) || []).length, 1, 'heading 34 appears once');
	    assert.equal((roadmap.match(/^### Phase 35:/gm) || []).length, 0, 'old heading 35 removed by renumber');
	    assert.equal((roadmap.match(/^#### Phase 27\.1:/gm) || []).length, 1, 'decimal heading 27.1 appears once');
	    assert.equal((roadmap.match(/^#### Phase 34\.1:/gm) || []).length, 1, 'decimal heading 34.1 appears once');
	    assert.equal((roadmap.match(/^#### Phase 35\.1:/gm) || []).length, 0, 'old decimal heading 35.1 removed by renumber');
	    assert.equal((roadmap.match(/\*\*Depends on\*\*:\s*Phase\s+28\b/g) || []).length, 1, 'bold depends-on with outside colon is decremented');
	    assert.equal((roadmap.match(/\*\*Depends on:\*\*\s*Phase\s+29\b/g) || []).length, 1, 'legacy bold depends-on with inside colon is decremented');
	    assert.equal((roadmap.match(/\*\*Depends on:\*\*\s*Phase\s+35\b/g) || []).length, 0, 'old depends-on 35 removed by renumber');
	    assert.equal((roadmap.match(/\b27-01-PLAN\.md\b/g) || []).length, 1, 'plan id 27-01 appears once');
	    assert.equal((roadmap.match(/\b34-01-PLAN\.md\b/g) || []).length, 1, 'plan id 34-01 appears once');
	    assert.equal((roadmap.match(/\b35-01-PLAN\.md\b/g) || []).length, 0, 'old plan id 35-01 removed by renumber');

	    for (let n = 27; n <= 34; n++) {
      assert.ok(
        fs.existsSync(path.join(tmpDir, '.planning', 'phases', `${String(n).padStart(2, '0')}-phase-${n + 1}`)),
        `phase directory ${n} should preserve original phase slug ${n + 1}`,
      );
    }
  });

  // #6643: every writable Progress `Phase` cell spelling of phase N is the row `phase remove` deletes and renumbers,
  // each later row keeping its own spelling. A word-prefixed cell (`Phase 4: D`) is left as written.
  function removeFromProgressTable(rows, headings, removed) {
    const lines = ['# Roadmap', '', '## Progress', '', '| Phase | Plans | Status | Notes |', '|---|---:|---|---|', ...rows, ''];
    for (const h of headings) lines.push(`### Phase ${h}: Name ${h}`, '**Goal:** g', '');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), lines.join('\n'));
    const result = runGsdTools(`phase remove ${removed} --force`, tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    return { roadmap, table: splitLines(roadmap).filter((l) => l.startsWith('|')).slice(2) };
  }

  const REMOVE_SPELLINGS = [
    ['N.', (id, name) => `${id}. ${name}`],
    ['N:', (id, name) => `${id}: ${name}`],
    ['N', (id) => `${id}`],
  ];

  for (const [label, spell] of REMOVE_SPELLINGS) {
    test(`#6643: phase remove deletes the ${label} Progress row and renumbers later ${label} rows in their own spelling`, () => {
      const rows = [1, 2, 3, 4].map((n) => `| ${spell(n, `Name${n}`)} | 0/1 | Planned | - |`);
      const { table } = removeFromProgressTable(rows, [1, 2, 3, 4], 2);
      // the removed phase's row is gone; old 3 -> 2 and old 4 -> 3 with their names untouched
      assert.deepEqual(table.map((l) => l.split('|')[1].trim()), [spell(1, 'Name1'), spell(2, 'Name3'), spell(3, 'Name4')]);
    });
  }

  test('#6643: phase remove renumbers a mixed-spelling Progress table and a decimal row in each row\'s own spelling', () => {
    const rows = [
      '| 1. A | 1/1 | Complete | - |',
      '| 2: B | 1/1 | Complete | - |',
      '| 3 | 0/1 | Planned | - |',
      '| 4. D | 0/1 | Planned | - |',
      '| 5: E | 0/1 | Planned | - |',
      '| 5.1 | 0/1 | Planned | - |',
      '| 5.2. F | 0/1 | Planned | - |',
      '| 6.1: H | 0/1 | Planned | - |',
    ];
    const { table } = removeFromProgressTable(rows, [1, 2, 3, 4, 5, '5.1', '5.2', '6.1'], 3);
    assert.deepEqual(table.map((l) => l.split('|')[1].trim()), [
      '1. A', '2: B', '3. D', '4: E', '4.1', '4.2. F', '5.1: H',
    ]);
  });

  for (const [label, spell] of [
    ['Phase N:', (id) => `Phase ${id}: N`], ['Phase N.', (id) => `Phase ${id}. N`], ['Phase N', (id) => `Phase ${id}`],
    ['**Phase** N', (id) => `**Phase** ${id}`], ['Phase **N**', (id) => `Phase **${id}**`],
  ]) {
    test(`#6643: phase remove neither deletes nor renumbers a word-prefixed ${label} Progress row`, () => {
      const rows = [1, 2, 10].map((n) => `| ${spell(n)} | 0/1 | Planned | - |`);
      const { table } = removeFromProgressTable(rows, [1, 2, 10], 2);
      assert.deepEqual(table, rows);
    });
  }

  // #6643: a Progress cell holding only the phase number is renumbered like `4 N4`, so it matches the renumbered heading.
  for (const [label, rows, expected] of [
    ['padded `| N |`', [1, 2, 3, 4].map((n) => `| ${n} | 0/1 | Planned | - |`), ['1', '2', '3']],
    ['compact `|N|`', [1, 2, 3, 4].map((n) => `|${n}|0/1|Planned|-|`), ['1', '2', '3']],
    ['zero-padded `| 0N |` (named rows drop the padding too)', [1, 2, 3, 4].map((n) => `| 0${n} | 0/1 | Planned | - |`), ['01', '2', '3']],
    ['decimal `| N.M |`', ['| 1 | 0/1 | Planned | - |', '| 2 | 0/1 | Planned | - |', '| 3 | 0/1 | Planned | - |', '| 3.1 | 0/1 | Planned | - |', '| 4 | 0/1 | Planned | - |'], ['1', '2', '2.1', '3']],
    ['two digits `| 10 |`', ['| 1 | 0/1 | Planned | - |', '| 2 | 0/1 | Planned | - |', '| 3 | 0/1 | Planned | - |', '| 10 | 0/1 | Planned | - |', '| 11 | 0/1 | Planned | - |'], ['1', '2', '9', '10']],
  ]) {
    test(`#6643: phase remove 2 renumbers a bare ${label} Progress cell, leaving the phase below the removed one unchanged`, () => {
      const { table } = removeFromProgressTable(rows, [1, 2, 3, 4, 5].slice(0, rows.length), 2);
      // the removed phase's row is gone, the row below it (phase 1) is untouched, and each later row follows its heading
      assert.deepEqual(table.map((l) => l.split('|')[1].trim()), expected);
    });
  }

  // #6643 r22: a table that is not column-aligned keeps each cell's own trailing pad, so `10` -> `9` does not grow the cell.
  for (const [label, rows, expected] of [
    ['unaligned `| N. Name |`', ['| 1. One | 0/1 | Planned | - |', '| 2. Two | 0/1 | Planned | - |', '| 3. Three | 0/1 | Planned | - |', '| 10. Ten | 0/1 | Planned | - |'],
      ['| 1. One | 0/1 | Planned | - |', '| 2. Three | 0/1 | Planned | - |', '| 9. Ten | 0/1 | Planned | - |']],
    ['compact `|N|`', ['|1|0/1|Planned|-|', '|2|0/1|Planned|-|', '|3|0/1|Planned|-|', '|10|0/1|Planned|-|'],
      ['|1|0/1|Planned|-|', '|2|0/1|Planned|-|', '|9|0/1|Planned|-|']],
  ]) {
    test(`#6643: phase remove 2 on a ${label} Progress table writes the renumbered 10 as 9 without growing its trailing pad`, () => {
      const { table } = removeFromProgressTable(rows, [1, 2, 3, 10], 2);
      assert.deepEqual(table, expected);
    });
  }

  // #6643 r22: the cell grammar reads emphasis around the id, so phase remove renumbers those cells too.
  test('#6643: phase remove 2 renumbers `**10.**` and `~~11~~` Progress cells, keeping the decoration around the renumbered id', () => {
    const rows = ['| 1. A | 0/1 | Planned | - |', '| 2. B | 0/1 | Planned | - |', '| **10.** J | 0/1 | Planned | - |', '| ~~11~~ | 0/1 | Planned | - |'];
    const { table } = removeFromProgressTable(rows, [1, 2, 10, 11], 2);
    assert.deepEqual(table, ['| 1. A | 0/1 | Planned | - |', '| **9.** J | 0/1 | Planned | - |', '| ~~10~~ | 0/1 | Planned | - |']);
  });

  // #6643 r21: a renumbered id is never wider (`10` -> `9`), so the cell keeps its raw width in a column-aligned table.
  for (const [label, cell] of [
    ['bare', (n) => String(n).padEnd(6)],
    ['named', (n) => `${n}. J`.padEnd(6)],
  ]) {
    test(`#6643: phase remove 9 on a column-aligned table keeps every ${label} Progress row as wide as the header when 10 narrows to 9`, () => {
      const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
      const lines = ['# Roadmap', '', '## Progress', '', '| Phase  | Plans |', '|--------|-------|',
        ...ids.map((n) => `| ${cell(n)} | 0/1   |`), ''];
      for (const n of ids) lines.push(`### Phase ${n}: Name ${n}`, '**Goal:** g', '');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), lines.join('\n'));
      const result = runGsdTools('phase remove 9 --force', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
      const table = splitLines(roadmap).filter((l) => l.startsWith('|'));
      assert.deepEqual(table.map((l) => l.length), table.map(() => table[0].length));
      assert.deepEqual(table.slice(2).map((l) => l.split('|')[1].trim().split('.')[0]), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    });
  }

  test('#6643: parity — after phase remove the Progress table, the readers and the headings name the same phase set', () => {
    const { parseProgressPhaseCell } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
    const { deriveProgressFromRoadmap } = require('../gsd-core/bin/lib/phase-lifecycle.cjs');
    const rows = [
      '| 1. A | 1/1 | Complete | - |',
      '| 2: B | 1/1 | Complete | - |',
      '| 3. C | 0/1 | Planned | - |',
      '| 4 | 0/1 | Planned | - |',
      '| 5. E | 0/1 | Planned | - |',
      '| 6: F | 0/1 | Planned | - |',
    ];
    const { roadmap, table } = removeFromProgressTable(rows, [1, 2, 3, 4, 5, 6], 4);
    const tableIds = table.map((l) => parseProgressPhaseCell(l.split('|')[1]).id);
    const headingIds = [...roadmap.matchAll(/^### Phase (\d+):/gm)].map((m) => m[1]);
    assert.deepEqual(tableIds, ['1', '2', '3', '4', '5']);
    assert.deepEqual(tableIds, headingIds);
    // The progress reader locates the canonical `Plans Complete` table; the helper's header names that column `Plans`.
    const canonical = roadmap.replace('| Phase | Plans | Status | Notes |', '| Phase | Plans Complete | Status | Completed |');
    assert.equal(deriveProgressFromRoadmap(canonical).totalPhases, tableIds.length);
  });

  test('#6643: phase remove under milestone-prefixed ids reads the Progress rows under that convention and never deletes or renumbers another phase\'s row', () => {
    // The base read the removed `03-02` as integer 3 and deleted phase `3-01`'s row. `3-0N` is one id under the convention.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    for (const id of ['03-01', '03-02', '03-03']) {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', `${id}-x`), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', `${id}-x`, `${id}-01-PLAN.md`), '# Plan');
    }
    const rows = ['| 3-01. A | 0/1 | Planned | - |', '| 3-02. B | 0/1 | Planned | - |', '| 3-03. C | 0/1 | Planned | - |'];
    const { table } = removeFromProgressTable(rows, ['3-01', '3-02', '3-03'], '03-02');
    const cellsOf = table.map((l) => l.split('|')[1].trim());
    assert.ok(cellsOf.includes('3-01. A'), `phase 3-01's row survives: ${JSON.stringify(cellsOf)}`);
    assert.ok(cellsOf.includes('3-03. C'), `phase 3-03's row survives unrenumbered: ${JSON.stringify(cellsOf)}`);
    assert.ok(!cellsOf.includes('3-02. B'), `the removed phase's own row is gone: ${JSON.stringify(cellsOf)}`);
    assert.deepEqual(cellsOf, ['3-01. A', '3-03. C']);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-02-x')), false, 'the removed phase directory is gone');
  });

  // limit-1 / limit / limit+1: the first, a middle and the last row of the milestone, the middle one spelled padded and unpadded.
  for (const [removed, arg] of [['3-01', '3-01'], ['3-02', '03-02'], ['3-02', '3-02'], ['3-03', '3-03']]) {
    test(`#6643: phase remove ${arg} under milestone-prefixed ids deletes exactly phase ${removed}'s own Progress row and heading and renumbers no other`, () => {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
      const ids = ['3-01', '3-02', '3-03'];
      for (const id of ids) {
        fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', `0${id}-x`), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', `0${id}-x`, `0${id}-01-PLAN.md`), '# Plan');
      }
      const rows = ids.map((id) => `| ${id}. N${id} | 0/1 | Planned | - |`);
      const { roadmap, table } = removeFromProgressTable(rows, ids, arg);
      const survivors = ids.filter((id) => id !== removed);
      assert.deepEqual(table.map((l) => l.split('|')[1].trim()), survivors.map((id) => `${id}. N${id}`));
      assert.deepEqual([...roadmap.matchAll(/^### Phase (\S+):/gm)].map((m) => m[1]), survivors);
    });
  }

  test('#6643: phase remove under the default convention deletes exactly the removed phase\'s own Progress row for the first, a middle and the last phase', () => {
    for (const removed of [1, 2, 3]) {
      cleanup(path.join(tmpDir, '.planning', 'phases'));
      for (const n of [1, 2, 3]) {
        fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', `0${n}-x${n}`), { recursive: true });
      }
      const { table } = removeFromProgressTable([1, 2, 3].map((n) => `| ${n}. N${n} | 0/1 | Planned | - |`), [1, 2, 3], removed);
      // every later row steps down one, keeping its own name; the removed phase's name is gone
      assert.deepEqual(table.map((l) => l.split('|')[1].trim()), [1, 2, 3].filter((n) => n !== removed).map((n, i) => `${i + 1}. N${n}`), `removing ${removed}`);
    }
  });

  test('#6643: phase remove under custom phase naming deletes exactly the removed phase\'s own Progress row (digit-led `2FA`, `P3`, first, middle, last)', () => {
    const ids = ['SETUP', '2FA', 'P3'];
    for (const removed of ids) {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
      cleanup(path.join(tmpDir, '.planning', 'phases'));
      for (const id of ids) {
        const dir = path.join(tmpDir, '.planning', 'phases', `${id}-x`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, '.phase-id'), id);
      }
      const { table } = removeFromProgressTable(ids.map((id) => `| ${id}. N${id} | 0/1 | Planned | - |`), ids, removed);
      assert.deepEqual(table.map((l) => l.split('|')[1].trim()), ids.filter((id) => id !== removed).map((id) => `${id}. N${id}`), `removing ${removed}`);
    }
  });

  // #6643 review r7: a milestone-prefixed `M-NN` removal renumbers nothing, so the directories, the ROADMAP headings and rows and
  // the `NN-MM` tokens in prose all keep their ids; a numeric removal plans every directory rename before it deletes anything.
  const phasesPath = (...p) => path.join(tmpDir, '.planning', 'phases', ...p);
  const roadmapPath = () => path.join(tmpDir, '.planning', 'ROADMAP.md');
  const writeRemoveRoadmap = (ids, prose = '') => {
    const lines = ['# Roadmap', '', '## Phases', '', ...ids.map((id) => `- [ ] **Phase ${id}: N${id}**`), '', '## Phase Details', ''];
    for (const id of ids) lines.push(`### Phase ${id}: N${id}`, `**Goal**: g${id}`, '');
    if (prose) lines.push(prose, '');
    lines.push('## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', ...ids.map((id) => `| ${id}. N${id} | 0/1 | Planned | - |`), '');
    fs.writeFileSync(roadmapPath(), lines.join('\n'));
  };
  const makeRemoveDirs = (dirs) => {
    for (const dir of dirs) {
      fs.mkdirSync(phasesPath(dir), { recursive: true });
      fs.writeFileSync(phasesPath(dir, `${dir.split('-')[0]}-01-PLAN.md`), '# Plan');
    }
  };
  const headingIds = (text) => [...text.matchAll(/^### Phase (\S+):/gm)].map((m) => m[1]);
  const rowIds = (text) => text.split('\n').filter((l) => /^\|\s*\d/.test(l)).map((l) => l.split('|')[1].trim().split('.')[0]);

  for (const [arg, removedDir, removedId] of [['3-01', '03-01-a', '3-01'], ['3-02', '03-02-b', '3-02'], ['03-02', '03-02-b', '3-02']]) {
    test(`#6643: phase remove ${arg} under milestone-prefixed ids keeps the later directories, headings, rows and NN-MM prose on their own ids`, () => {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
      const ids = ['3-01', '3-02', '3-03', '4-01'];
      const dirs = ['03-01-a', '03-02-b', '03-03-c', '04-01-d'];
      makeRemoveDirs(dirs);
      writeRemoveRoadmap(ids, 'Requirements map: AUTH-1 -> 04-01, AUTH-2 -> 03-03, plan 04-01-01-PLAN.md.');
      const result = runGsdTools(`phase remove ${arg} --force`, tmpDir);
      assert.ok(result.success, result.error);
      const out = JSON.parse(result.output);
      assert.equal(out.directory_deleted, removedDir);
      assert.deepEqual(out.renamed_directories, [], 'no directory is renumbered');
      const survivors = ids.filter((id) => id !== removedId);
      assert.deepEqual(fs.readdirSync(phasesPath()).sort(), dirs.filter((d) => d !== removedDir));
      const roadmap = fs.readFileSync(roadmapPath(), 'utf8');
      assert.deepEqual(headingIds(roadmap), survivors);
      assert.deepEqual(rowIds(roadmap), survivors);
      assert.ok(roadmap.includes('AUTH-1 -> 04-01, AUTH-2 -> 03-03, plan 04-01-01-PLAN.md.'), 'the NN-MM prose tokens keep the ids the headings and directories keep');
    });
  }

  test('#6643: phase remove of a milestone-prefixed phase does not shift a later `Depends on` by the removed id\'s leading integer', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    makeRemoveDirs(['03-01-a', '04-01-d', '04-02-e']);
    writeRemoveRoadmap(['3-01', '4-01', '4-02']);
    fs.writeFileSync(roadmapPath(), fs.readFileSync(roadmapPath(), 'utf8').replace('**Goal**: g4-02', '**Goal**: g4-02\n**Depends on**: Phase 4-01'));
    const result = runGsdTools('phase remove 3-01 --force', tmpDir);
    assert.ok(result.success, result.error);
    assert.match(fs.readFileSync(roadmapPath(), 'utf8'), /\*\*Depends on\*\*: Phase 4-01\b/);
  });

  test('#6643: phase remove 1 with identical slugs (01-x, 02-x, 03-x) renames in an order that cannot collide', () => {
    makeRemoveDirs(['01-x', '02-x', '03-x']);
    writeRemoveRoadmap(['1', '2', '3']);
    const result = runGsdTools('phase remove 1 --force', tmpDir);
    assert.ok(result.success, result.error);
    assert.deepEqual(JSON.parse(result.output).renamed_directories, [{ from: '02-x', to: '01-x' }, { from: '03-x', to: '02-x' }]);
    assert.deepEqual(fs.readdirSync(phasesPath()).sort(), ['01-x', '02-x']);
    assert.deepEqual(fs.readdirSync(phasesPath('01-x')), ['01-01-PLAN.md'], 'the former phase 2 artifact followed its directory');
    assert.deepEqual(fs.readdirSync(phasesPath('02-x')), ['02-01-PLAN.md']);
    assert.deepEqual(headingIds(fs.readFileSync(roadmapPath(), 'utf8')), ['1', '2']);
  });

  test('#6643: phase remove 5.1 with identical slugs (05.1-x, 05.2-x, 05.3-x) renames the decimals in an order that cannot collide', () => {
    makeRemoveDirs(['05-x', '05.1-x', '05.2-x', '05.3-x']);
    writeRemoveRoadmap(['5', '5.1', '5.2', '5.3']);
    const result = runGsdTools('phase remove 5.1 --force', tmpDir);
    assert.ok(result.success, result.error);
    assert.deepEqual(fs.readdirSync(phasesPath()).sort(), ['05-x', '05.1-x', '05.2-x']);
    assert.deepEqual(headingIds(fs.readFileSync(roadmapPath(), 'utf8')), ['5', '5.1', '5.2']);
  });

  test('#6643: a renumbering destination that is already taken refuses with the removed directory and ROADMAP.md untouched', () => {
    makeRemoveDirs(['01-a', '02-x', '03-x']);
    fs.writeFileSync(phasesPath('01-x'), 'a stray file where the renumbering must put 02-x');
    writeRemoveRoadmap(['1', '2', '3']);
    const roadmapBefore = fs.readFileSync(roadmapPath(), 'utf8');
    const result = runGsdTools('phase remove 1 --force', tmpDir);
    assert.equal(result.success, false);
    assert.match(result.error, /01-x already exists/);
    assert.deepEqual(fs.readdirSync(phasesPath()).sort(), ['01-a', '01-x', '02-x', '03-x'], 'nothing was deleted or moved');
    assert.equal(fs.readdirSync(phasesPath('01-a')).length, 1, 'the removed phase\'s directory keeps its contents');
    assert.equal(fs.readFileSync(roadmapPath(), 'utf8'), roadmapBefore);
  });

  test('#6643: two directories that renumber onto one name refuse before anything is deleted', () => {
    makeRemoveDirs(['01-a', '02-x', '2-x']);
    writeRemoveRoadmap(['1', '2']);
    const roadmapBefore = fs.readFileSync(roadmapPath(), 'utf8');
    const result = runGsdTools('phase remove 1 --force', tmpDir);
    assert.equal(result.success, false);
    assert.deepEqual(fs.readdirSync(phasesPath()).sort(), ['01-a', '02-x', '2-x']);
    assert.equal(fs.readFileSync(roadmapPath(), 'utf8'), roadmapBefore);
  });

  test('#6643: phase remove 5.1 moves a stray file at a renumbered decimal artifact\'s destination aside and reports it, never overwriting it', () => {
    makeRemoveDirs(['05-x', '05.1-w', '05.2-y']);
    fs.writeFileSync(phasesPath('05.2-y', '05.2-01-PLAN.md'), 'plan of phase 5.2');
    fs.writeFileSync(phasesPath('05.2-y', '05.1-01-PLAN.md'), 'stray');
    writeRemoveRoadmap(['5', '5.1', '5.2']);
    const result = runGsdTools('phase remove 5.1 --force', tmpDir);
    assert.ok(result.success, result.error);
    const out = JSON.parse(result.output);
    assert.deepEqual(out.renamed_file_collisions, [{ from: '05.2-01-PLAN.md', to: '05.1-01-PLAN.md', displaced_to: '05.1-01-PLAN.md.orphaned' }]);
    assert.deepEqual(fs.readdirSync(phasesPath('05.1-y')).sort(), ['05.1-01-PLAN.md', '05.1-01-PLAN.md.orphaned']);
    assert.equal(fs.readFileSync(phasesPath('05.1-y', '05.1-01-PLAN.md'), 'utf8'), 'plan of phase 5.2', 'the phase\'s own artifact takes the canonical name');
    assert.equal(fs.readFileSync(phasesPath('05.1-y', '05.1-01-PLAN.md.orphaned'), 'utf8'), 'stray', 'the stray file is kept, not destroyed');
  });

  // #6643 r9: a bullet-only ROADMAP records an inserted phase in its Progress table through the owner the heading style uses.
  const BULLET_PROGRESS_ROWS = ['| 1. One | 1/1 | Complete | 2026-03-01 |', '| 2. Two | 0/1 | Planned | - |'];
  const bulletRoadmap = (rows) => ['# Roadmap', '', '## Phases', '', '- [x] **Phase 1: One**', '- [ ] **Phase 2: Two**', '',
    ...(rows ? ['## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', ...rows, ''] : [])].join('\n');
  const insertAfterOne = () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\ngsd_state_version: 1.0\nstatus: executing\n---\n# Project State\n\n**Current Phase:** 1\n');
    makeRemoveDirs(['01-one', '02-two']);
    const result = runGsdTools('phase insert 1 Hotfix', tmpDir);
    assert.ok(result.success, result.error);
    return JSON.parse(result.output);
  };

  test('#6643: phase insert on a bullet-only ROADMAP with a Progress table adds the row in phase order, reports it and lists the phase in state.json', () => {
    fs.writeFileSync(roadmapPath(), bulletRoadmap(BULLET_PROGRESS_ROWS));
    const out = insertAfterOne();
    assert.equal(out.roadmap_entry, 'checklist');
    assert.equal(out.progress_table, 'updated');
    assert.equal(out.execution_order, 'not updated', 'the ROADMAP has no execution-order line to edit');
    const roadmap = fs.readFileSync(roadmapPath(), 'utf8');
    assert.match(roadmap, /^- \[ \] \*\*Phase 01\.1: Hotfix\*\*$/m);
    const rows = splitLines(roadmap).filter((l) => /^\|\s*\d/.test(l)).map((l) => l.split('|')[1].trim());
    assert.deepEqual(rows, ['1. One', '1.1. Hotfix', '2. Two']);
    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, '.planning', 'state.json'), 'utf8'));
    assert.deepEqual(state.phases.map((p) => p.number), ['1', '1.1', '2']);
  });

  test('#6643: phase insert of a non-bold bullet entry on a ROADMAP with a Progress table still adds the row and lists the phase in state.json', () => {
    fs.writeFileSync(roadmapPath(), bulletRoadmap(BULLET_PROGRESS_ROWS).replace('- [x] **Phase 1: One**', '- [x] Phase 1: One').replace('- [ ] **Phase 2: Two**', '- [ ] Phase 2: Two'));
    const out = insertAfterOne();
    assert.equal(out.progress_table, 'updated');
    const roadmap = fs.readFileSync(roadmapPath(), 'utf8');
    const rows = splitLines(roadmap).filter((l) => /^\|\s*\d/.test(l)).map((l) => l.split('|')[1].trim());
    assert.deepEqual(rows, ['1. One', '1.1. Hotfix', '2. Two']);
    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, '.planning', 'state.json'), 'utf8'));
    assert.deepEqual(state.phases.map((p) => p.number), ['1', '1.1', '2']);
  });

  test('#6643: phase insert on a bullet-only ROADMAP without a Progress table invents no table and reports the row as not updated', () => {
    fs.writeFileSync(roadmapPath(), bulletRoadmap(null));
    const out = insertAfterOne();
    assert.equal(out.roadmap_entry, 'checklist');
    assert.equal(out.progress_table, 'not updated');
    assert.equal(out.execution_order, 'not updated');
    const roadmap = fs.readFileSync(roadmapPath(), 'utf8');
    assert.match(roadmap, /^- \[ \] \*\*Phase 01\.1: Hotfix\*\*$/m);
    assert.doesNotMatch(roadmap, /^\|/m, 'no table was written');
  });

  // #6643 F4: heading, checklist entry and Progress row of a phase are renumbered together, decimals included.
  function removeFromFullRoadmap(ids, removed) {
    const lines = ['# Roadmap', '', '## Phases', '', ...ids.map((id) => `- [ ] **Phase ${id}: P${id}**`), '', '## Phase Details', ''];
    for (const id of ids) lines.push(`### Phase ${id}: P${id}`, '**Goal**: g', '');
    lines.push('## Progress', '', '| Phase | Plans | Status | Notes |', '|---|---:|---|---|', ...ids.map((id) => `| ${id}. P${id} | 0/1 | Planned | - |`), '');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), lines.join('\n'));
    const result = runGsdTools(`phase remove ${removed} --force`, tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    return {
      checklist: [...roadmap.matchAll(/^- \[ \] \*\*Phase (\d{1,3}(?:\.\d{1,3})?):/gm)].map((m) => m[1]),
      headings: [...roadmap.matchAll(/^### Phase (\d{1,3}(?:\.\d{1,3})?):/gm)].map((m) => m[1]),
      rows: splitLines(roadmap).filter((l) => l.startsWith('|')).slice(2).map((l) => /^(\d+(?:\.\d+)*)\./.exec(l.split('|')[1].trim())[1]),
    };
  }

  test('#6643: removing integer phase 3 renumbers the decimal checklist entries with their headings and rows (5.1 -> 4.1)', () => {
    const { checklist, headings, rows } = removeFromFullRoadmap(['1', '2', '3', '4', '5', '5.1', '5.2', '6'], 3);
    assert.deepEqual(headings, ['1', '2', '3', '4', '4.1', '4.2', '5']);
    assert.deepEqual(checklist, headings);
    assert.deepEqual(rows, headings);
  });

  test('#6643: removing decimal phase 5.1 renumbers the later sibling decimals in headings, checklist and rows (5.2 -> 5.1, 5.3 -> 5.2)', () => {
    const { checklist, headings, rows } = removeFromFullRoadmap(['4', '5', '5.1', '5.2', '5.3', '6', '6.2'], '5.1');
    assert.deepEqual(headings, ['4', '5', '5.1', '5.2', '6', '6.2']);
    assert.deepEqual(checklist, headings);
    assert.deepEqual(rows, headings);
  });

  test('#6643: removing the last decimal sibling leaves the others untouched', () => {
    const { checklist, headings, rows } = removeFromFullRoadmap(['5', '5.1', '5.2', '6'], '5.2');
    assert.deepEqual(headings, ['5', '5.1', '6']);
    assert.deepEqual(checklist, headings);
    assert.deepEqual(rows, headings);
  });

  test('#5007: Depends-on field decrement preserves absent field, non-numeric value, and trailing annotation (PlanningDoc seam migration)', () => {
    const roadmap = [
      '# Roadmap',
      '',
      '## Progress',
      '',
      '| Phase | Plans | Status | Notes |',
      '|---|---:|---|---|',
      '| 1. Phase 1 | 0/1 | Planned | - |',
      '| 2. Phase 2 | 0/1 | Planned | - |',
      '| 3. Phase 3 | 0/1 | Planned | - |',
      '| 4. Phase 4 | 0/1 | Planned | - |',
      '',
      '### Phase 1: First',
      '**Goal:** Bootstrap',
      '',
      '### Phase 2: No dependency field at all',
      '**Goal:** Independent work',
      '',
      '### Phase 3: Non-numeric dependency',
      '**Goal:** Root-adjacent',
      '**Depends on:** Nothing',
      '',
      '### Phase 4: Dependency with a trailing annotation',
      '**Goal:** Downstream',
      '**Depends on:** Phase 3 — blocks release until 3 ships',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    for (const [n, slug] of [[1, '01-first'], [2, '02-no-dep'], [3, '03-non-numeric'], [4, '04-trailing']]) {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', `${String(n).padStart(2, '0')}-${slug}`), {
        recursive: true,
      });
    }

    const result = runGsdTools('phase remove 1 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const updated = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Phase 2 (renumbered to 1) never had a "Depends on" field — the seam
    // migration must not invent one; the section stays exactly as authored
    // (scoped to just this section, up to the next heading, so a later
    // section's own "Depends on" field can't leak into the check). Plain
    // indexOf slicing, not a regex, to stay CRLF-safe.
    const noDepHeadingStart = updated.indexOf('### Phase 1: No dependency field at all');
    assert.ok(noDepHeadingStart !== -1, 'renumbered "no dependency" section heading found');
    const nextHeadingStart = updated.indexOf('### Phase 2:', noDepHeadingStart);
    assert.ok(nextHeadingStart !== -1, 'next section heading found');
    const noDepSection = updated.slice(noDepHeadingStart, nextHeadingStart);
    assert.ok(noDepSection.includes('**Goal:** Independent work'), 'section body preserved');
    assert.ok(!noDepSection.includes('**Depends on'), 'absent Depends-on field must not be synthesized');

    // Phase 3 (renumbered to 2) had a non-numeric "Nothing" value — no
    // "Phase N" prefix to decrement, so it must be left byte-for-byte intact.
    assert.ok(updated.includes('**Depends on:** Nothing'), 'non-numeric Depends-on value is left untouched');

    // Phase 4 (renumbered to 3) depended on Phase 3 (now Phase 2) — the
    // numeric token decrements but the ` — ` trailing annotation must survive
    // verbatim (this is exactly the boldField grammar's trailingSpan).
    assert.ok(
      updated.includes('**Depends on:** Phase 2 — blocks release until 3 ships'),
      'trailing annotation after the decremented dependency number must be preserved verbatim',
    );
  });

  // #4998 Codex review: the seam refuses a value carrying U+2028/U+2029, and
  // this loop skips a refused field — so a `Depends on` that already carried
  // one kept its old number: Phase 4 (now 3) depended on itself. A value whose
  // text from the separator on is unchanged is accepted, so it renumbers.
  test('#4998: a Depends-on value already carrying U+2028 is still decremented, its tail verbatim', () => {
    const sep = '\u2028';
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: First',
      '**Goal:** Bootstrap',
      '',
      '### Phase 2: Removed',
      '**Goal:** Gone',
      '',
      '### Phase 3: Producer',
      '**Goal:** Produce',
      '',
      '### Phase 4: Consumer',
      '**Goal:** Consume',
      `**Depends on:** Phase 3${sep}(after approval)`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    for (const slug of ['01-first', '02-removed', '03-producer', '04-consumer']) {
      fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', slug), { recursive: true });
    }

    const result = runGsdTools('phase remove 2 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const updated = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(updated.includes('### Phase 3: Consumer'), updated);
    assert.ok(updated.includes(`**Depends on:** Phase 2${sep}(after approval)`), `dependency not renumbered:\n${updated}`);
  });

  test('#2245 F3: Progress-ordinal renumber re-escapes an escaped pipe in the Phase cell', () => {
    // The renumber's `newValue` callback builds its replacement from the
    // CURRENT (unescaped) cell value and used to splice it back verbatim —
    // an escaped `\|` in the cell de-escapes to a literal `|` and splits the
    // cell into an extra column when spliced back unescaped.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foo
- [ ] Phase 2: Bar
- [ ] Phase 3: Parser | Lexer

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|-----------------|--------|-----------|
| 1. Foo | 0/1 | Pending | - |
| 2. Bar | 0/1 | Pending | - |
| 3. Parser \\| Lexer | 0/1 | Pending | - |
`,
    );

    const result = runGsdTools('phase remove 2 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes('| 2. Parser \\| Lexer | 0/1 | Pending | - |'),
      `the escaped pipe must survive the renumber intact:\n${roadmap}`,
    );
    // Reject the de-escaped, cell-splitting shape.
    assert.ok(
      !/\|\s*2\. Parser \|\s*Lexer\s*\|\s*0\/1\s*\|/.test(roadmap),
      'the row must not have split into an extra column',
    );
  });

  test('#2245 F8: Progress-ordinal renumber padding-recovery is keyed by row index, not trimmed value', () => {
    // Two rows with identical TRIMMED Phase text but different padding: an
    // already-rewritten row's NEW value can coincide with a still-unprocessed
    // row's PRE-edit value, so a content-keyed padding lookup can steal the
    // wrong (already-rewritten) row's padding.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Anchor

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|-----------------|--------|-----------|
| 4. Foo   | 0/1 | Pending | - |
| 3. Foo | 0/1 | Pending | - |
`,
    );

    const result = runGsdTools('phase remove 1 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes('| 3. Foo   | 0/1 | Pending | - |'),
      `row 4->3 must keep its OWN (3-space) padding:\n${roadmap}`,
    );
    assert.ok(
      roadmap.includes('| 2. Foo | 0/1 | Pending | - |'),
      `row 3->2 must keep its OWN (1-space) padding, not borrow row 4->3's:\n${roadmap}`,
    );
  });

  test('#2143 audit: removing the LAST phase preserves a trailing ## Progress section and its table', () => {
    // Root cause: updateRoadmapAfterPhaseRemoval's whole-section delete used to
    // be a raw greedy regex whose lookahead only recognised ANOTHER "Phase N:"
    // heading as a stop boundary. Removing the LAST phase left no such heading
    // to stop at, so the lazy [\s\S]*? scan ran to EOF and swept away
    // everything after it — including a trailing `## Progress` heading and its
    // tracking table (data loss). Fixed by migrating the delete onto
    // deleteSection (markdown-sectionizer.cjs), whose level-bounded stop halts
    // at the next heading of the SAME-OR-HIGHER level regardless of its text.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: Auth
**Goal:** Authentication

## Progress

| Phase | Plans | Status | Completed |
|---|---|---|---|
| 1 | 0/1 | Planned | - |
| 2 | 0/1 | Planned | - |
`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });

    const result = runGsdTools('phase remove 2 --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('Phase 2: Auth'), 'removed Phase 2 section must be gone');
    assert.ok(!roadmap.includes('Authentication'), 'removed Phase 2 body content must be gone');
    assert.ok(roadmap.includes('### Phase 1: Foundation'), 'Phase 1 (untouched) must survive');
    assert.ok(
      roadmap.includes('## Progress'),
      'trailing ## Progress heading must survive removing the LAST phase — the #2143 audit data-loss bug',
    );
    assert.ok(
      roadmap.includes('| Phase | Plans | Status | Completed |'),
      'Progress table header must survive',
    );
    assert.ok(
      roadmap.includes('| 1 | 0/1 | Planned | - |'),
      "Phase 1's own progress row must survive",
    );
  });

  test('#2245 audit: COMPACT unpadded Progress row for the removed phase is deleted (deleteTableRow migration)', () => {
    // Root cause: the prior ROW-DELETION regex was
    // `\|\s*${escaped}\.?\s[^|]*\|` — the `\.?\s` required a WHITESPACE
    // character immediately after the phase number. A fully compact, unpadded
    // row (no spaces around any pipe, e.g. `|2|0/2|Planned|-|`) has the
    // closing `|` immediately after the digit — no whitespace to match — so
    // the row was never recognised and the removed phase's stale row was left
    // behind. Migrated onto deleteTableRow (ADR-2143 §7), which matches the
    // row by its FIRST cell's value regardless of padding.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: Beta
**Goal:** Something

### Phase 3: Features
**Goal:** Core features

## Progress

|Phase|Plans Complete|Status|Completed|
|---|---|---|---|
|1|0/1|Planned|-|
|2|0/2|Planned|-|
|3|0/1|Planned|-|
`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-beta'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      !roadmap.includes('|2|0/2|Planned|-|'),
      'the COMPACT phase-2 progress row must be deleted (it survived pre-fix)',
    );
    assert.ok(roadmap.includes('|1|0/1|Planned|-|'), "phase 1's compact progress row must survive");
    assert.ok(
      roadmap.includes('|2|0/1|Planned|-|') && !roadmap.includes('|3|0/1|Planned|-|'),
      "phase 3's compact progress row survives as `|2|` — a bare cell is renumbered with its heading and directory (#6643)",
    );
  });

  test('#2245 audit: a PADDED Progress table deletes exactly the removed row, byte-parity on the rest', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Setup

### Phase 2: Beta
**Goal:** Something

### Phase 3: Features
**Goal:** Core features

## Progress

| Phase | Plans Complete | Status      | Completed  |
|-------|-----------------|-------------|------------|
| 1. Foundation | 2/2 | Complete    | 2026-01-01 |
| 2. Beta       | 1/2 | In Progress |            |
| 3. Features   | 0/2 | Planned     |            |
`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-beta'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-features'), { recursive: true });

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('2. Beta'), 'removed phase 2 progress row must be gone');
    assert.ok(
      roadmap.includes('| Phase | Plans Complete | Status      | Completed  |'),
      'Progress table header must be byte-identical',
    );
    assert.ok(
      roadmap.includes('|-------|-----------------|-------------|------------|'),
      'Progress table delimiter row must be byte-identical',
    );
    assert.ok(
      roadmap.includes('| 1. Foundation | 2/2 | Complete    | 2026-01-01 |'),
      "phase 1's row must be byte-identical (untouched)",
    );
    // Phase 3 is renumbered to phase 2 (its heading and phases/ directory both
    // become "2" once phase 2 is removed) — the pre-existing renumber block
    // below (untouched by this migration) decrements its Progress-table
    // ordinal too, `3.` -> `2.`, so the surviving row's phase number tracks
    // its new identity consistently with the heading/directory; every OTHER
    // byte of the row (padding, Plans/Status/Completed cells) stays identical.
    assert.ok(
      !roadmap.includes('| 3. Features   | 0/2 | Planned     |            |'),
      'the stale phase-3 ordinal must not survive once renumbered to phase 2',
    );
    assert.ok(
      roadmap.includes('| 2. Features   | 0/2 | Planned     |            |'),
      "surviving row's Plans/Status/Completed cells stay byte-identical; only its leading ordinal renumbers 3->2",
    );
  });

  // ─── #2640: state_updated must reflect actual content change, and progress
  // frontmatter must be resync'd even when the body lacks 'Total Phases:'. ──

  test('#2640 — state_updated reflects actual content change (not just file existence)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: A\n**Goal:** x\n\n### Phase 2: B\n**Goal:** y\n`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-b'), { recursive: true });
    // STATE.md with 'Total Phases:' body field + progress frontmatter
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\ngsd_state_version: 1.0\ncurrent_phase: 1\nprogress:\n  total_phases: 2\n  completed_phases: 0\n  percent: 0\n---\n\n# State\n\nTotal Phases: 2\n`,
    );
    const beforeState = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.state_updated, true, 'state_updated must be true when STATE.md content changed');
    // Body 'Total Phases:' must be decremented from 2 to 1.
    const afterState = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    // #3685: earn the `true` above — assert the file's content actually
    // differs from the pre-call snapshot, not merely that it exists.
    assert.notEqual(afterState, beforeState, '#3685: STATE.md content must actually change when state_updated is true');
    const bodyMatch = afterState.match(/^Total Phases:\s*(\d+)/m);
    assert.ok(bodyMatch, 'body must have Total Phases field after remove');
    assert.strictEqual(bodyMatch[1], '1', `body 'Total Phases:' must be 1 after removing one of 2 phases; got ${bodyMatch[1]}`);
    // Frontmatter progress.total_phases must agree.
    const fmMatch = afterState.match(/total_phases:\s*(\d+)/);
    assert.ok(fmMatch, 'frontmatter must have total_phases');
    assert.strictEqual(fmMatch[1], '1', `frontmatter progress.total_phases must be 1; got ${fmMatch[1]}`);
  });

  test('#2640 — progress.total_phases resync\'d even when body lacks Total Phases', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: A\n**Goal:** x\n\n### Phase 2: B\n**Goal:** y\n\n### Phase 3: C\n**Goal:** z\n`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-b'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-c'), { recursive: true });
    // STATE.md with NO 'Total Phases:' body field, but with progress frontmatter
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\ngsd_state_version: 1.0\ncurrent_phase: 1\nprogress:\n  total_phases: 3\n  completed_phases: 0\n  percent: 0\n---\n\n# State\n\nNo body phase count here.\n`,
    );

    const beforeState = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const beforeMatch = beforeState.match(/total_phases:\s*(\d+)/);
    assert.ok(beforeMatch && beforeMatch[1] === '3', 'precondition: total_phases should be 3');

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const afterState = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const afterMatch = afterState.match(/total_phases:\s*(\d+)/);
    assert.ok(afterMatch, `STATE.md frontmatter must still have total_phases after remove; got:\n${afterState}`);
    // Must be exactly 2 — 3 phases minus 1 removed. Asserting the exact value
    // catches a wrong count (not just "not 3").
    assert.strictEqual(afterMatch[1], '2',
      `total_phases must be exactly 2 after removing one of 3 phases; got ${afterMatch[1]}`);
  });

  test('#2640 — state_updated is false when STATE.md does not exist', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: A\n**Goal:** x\n`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-a'), { recursive: true });
    // No STATE.md

    const result = runGsdTools('phase remove 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.state_updated, false, 'state_updated must be false when no STATE.md exists');
  });

  // #3685: roadmap_updated used to be reported as a hardcoded `true` —
  // #2640/#2974 already fixed this call site's sibling `state_updated` flag
  // to reflect a real content diff (via readModifyWriteStateMd's returned
  // boolean); roadmap_updated is now fixed the same way, via
  // updateRoadmapAfterPhaseRemoval's own before/after content comparison.
  test('roadmap_updated is false when ROADMAP.md comes out byte-identical (#3685)', () => {
    // Target phase number appears nowhere in ROADMAP.md (no heading, no
    // dependency reference, no progress-table row, and higher than every
    // existing phase number so no renumbering fires) and has no directory —
    // updateRoadmapAfterPhaseRemoval's section-delete/renumber/row-delete
    // passes are all no-matches, so `content` never diverges from
    // `originalContent`.
    //
    // The fixture is written in ALREADY-NORMALIZED form (a blank line after
    // the `###` heading) so the byte-identity assertion below compares a
    // normalized pre-image against a normalized post-image. A hand-authored
    // fixture that skips that blank line is NOT in the shape
    // platformWriteSync's own normalizer produces, so writing it back
    // through the same normalizing write path gains the blank line even
    // though no phase data changed — that's the writer's own formatting
    // pass reformatting an un-normalized input, not a real content change,
    // and asserting byte-identity against such a fixture is unsound.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Foundation\n\n**Goal:** Setup\n\n## Progress\n\n| Phase | Status |\n|-------|--------|\n| 1 | Done |\n`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    const roadmapBefore = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    const result = runGsdTools('phase remove 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmapAfter = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal(roadmapAfter, roadmapBefore, 'ROADMAP.md must be byte-identical when the removed phase is absent from it');
    const out = JSON.parse(result.output);
    assert.strictEqual(
      out.roadmap_updated, false,
      'roadmap_updated was hardcoded true here, masking the no-op (#3685)',
    );
  });

  test('roadmap_updated is true and ROADMAP.md content actually changes on a genuine removal (#3685)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 2: Auth\n**Goal:** Authentication\n\n## Progress\n\n| Phase | Status |\n|-------|--------|\n| 1 | Done |\n| 2 | Planned |\n`,
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });
    const roadmapBefore = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmapAfter = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.notEqual(roadmapAfter, roadmapBefore, 'precondition: ROADMAP.md content must actually change');
    const out = JSON.parse(result.output);
    assert.strictEqual(out.roadmap_updated, true, 'roadmap_updated must be true for a genuine removal');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase complete command
// ─────────────────────────────────────────────────────────────────────────────

describe('phase complete canonical verification gate (#1522)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // #5118: an out-of-set report status (`unexpected_value`) is no longer a
  // routed "unknown" status that the gate refuses — it is the owner's hard
  // error, `verification_status_invalid`, naming the value and the accepted
  // set. Decision B: it still fails before ROADMAP or STATE is touched.
  for (const [name, verificationStatus, expectedMessage, expectedReason] of [
    ['missing verification report', null, /No verification report found/i, 'phase_verification_incomplete'],
    ['unknown verification status', 'unexpected_value', /"unexpected_value".*passed \| gaps_found \| human_needed/i, 'verification_status_invalid'],
    ['human-needed verification status', 'human_needed', /Human verification required/i, 'phase_verification_incomplete'],
    ['gap-bearing verification status', 'gaps_found', /Gaps found/i, 'phase_verification_incomplete'],
  ]) {
    test(`blocks ${name} before mutating ROADMAP or STATE`, () => {
      writePhaseCompleteVerificationGateFixture(tmpDir, verificationStatus);
      const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      const beforeRoadmap = fs.readFileSync(roadmapPath, 'utf-8');
      const beforeState = fs.readFileSync(statePath, 'utf-8');

      const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);

      assert.equal(result.success, false, 'phase complete must fail when verification has not passed');
      const errorPayload = JSON.parse(result.error);
      assert.equal(errorPayload.reason, expectedReason);
      assert.match(errorPayload.message, expectedMessage);
      assert.equal(fs.readFileSync(roadmapPath, 'utf-8'), beforeRoadmap);
      assert.equal(fs.readFileSync(statePath, 'utf-8'), beforeState);
    });
  }

  test('allows passed verification to complete and advance the phase', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');

    const result = runGsdTools(['phase', 'complete', '1'], tmpDir);

    assert.equal(result.success, true, `phase complete failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.equal(output.completed_phase, '1');
    assert.equal(output.next_phase, '02');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.match(roadmap, /- \[x\] Phase 1: Foundation/);
    assert.match(state, /\*\*Current Phase:\*\* 02/);
  });

  test('blocks stale passed verification when summaries changed later', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const summaryPath = path.join(tmpDir, '.planning', 'phases', '01-foundation', '01-01-SUMMARY.md');
    const verificationPath = path.join(tmpDir, '.planning', 'phases', '01-foundation', '01-VERIFICATION.md');
    const beforeRoadmap = fs.readFileSync(roadmapPath, 'utf-8');
    const beforeState = fs.readFileSync(statePath, 'utf-8');

    const older = new Date('2025-01-01T00:00:00.000Z');
    const newer = new Date('2025-01-01T00:01:00.000Z');
    fs.utimesSync(verificationPath, older, older);
    fs.utimesSync(summaryPath, newer, newer);

    const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);

    assert.equal(result.success, false, 'phase complete must fail when verification is stale');
    const errorPayload = JSON.parse(result.error);
    assert.equal(errorPayload.reason, 'phase_verification_incomplete');
    assert.match(errorPayload.message, /stale/i);
    // #2617: the blocked-completion message now projects next_command onto the
    // runtime's installed surface. This project has no runtime configured, so it
    // takes the `claude` default — the canonical `/gsd-` hyphen form. The colon
    // form this previously asserted is the deprecated shape #2617 removed.
    assert.match(errorPayload.message, /\/gsd-execute-phase 0?1/);
    assert.equal(fs.readFileSync(roadmapPath, 'utf-8'), beforeRoadmap);
    assert.equal(fs.readFileSync(statePath, 'utf-8'), beforeState);
  });
});

// #3685: cmdPhaseComplete's roadmap_updated/state_updated flags were computed
// via fs.existsSync(roadmapPath) / fs.existsSync(statePath) — true whenever
// the file merely EXISTS, even when the transaction rewrote nothing. The
// sibling requirements_updated (line ~2951 in src/phase.cts) already honors
// the correct contract: true only when that file's content actually changed
// in the transaction. Clock is pinned (GSD_TEST_MODE + GSD_NOW_MS) because
// syncStateFrontmatter stamps a millisecond-resolution `last_updated:` field
// on every STATE.md write pass — an unpinned second run would genuinely
// differ by that timestamp alone, masking the no-op these tests need to
// observe (see .gsd/bug/fix-3685-phase-complete-write-flags/repro-pinned.cjs
// for the standalone reproduction).
describe('phase complete write-flag content-change contract (#3685)', () => {
  let tmpDir;
  const PINNED_CLOCK_ENV = { GSD_TEST_MODE: '1', GSD_NOW_MS: '1750000000000' };

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('roadmap_updated is false when the transaction rewrites nothing (#3685)', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    const run1 = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(run1.success, `first phase complete failed: ${run1.error}`);
    const roadmapAfter1 = fs.readFileSync(roadmapPath, 'utf-8');

    // Second call: phase 1 is already complete, so this is a genuine no-op
    // against ROADMAP.md. Re-write the passed marker first so the #1522
    // verification gate does not itself refuse the second call.
    const run2 = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(run2.success, `second phase complete failed: ${run2.error}`);
    const roadmapAfter2 = fs.readFileSync(roadmapPath, 'utf-8');

    assert.equal(roadmapAfter2, roadmapAfter1, 'ROADMAP.md must be byte-identical across the no-op second run');
    const parsed2 = JSON.parse(run2.output);
    assert.strictEqual(
      parsed2.roadmap_updated, false,
      'fs.existsSync() reported true here, masking the no-op (#3685)',
    );
  });

  test('state_updated is false when the transaction rewrites nothing (#3685)', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');

    const run1 = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(run1.success, `first phase complete failed: ${run1.error}`);
    const stateAfter1 = fs.readFileSync(statePath, 'utf-8');

    const run2 = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(run2.success, `second phase complete failed: ${run2.error}`);
    const stateAfter2 = fs.readFileSync(statePath, 'utf-8');

    assert.equal(stateAfter2, stateAfter1, 'STATE.md must be byte-identical across the no-op second run');
    const parsed2 = JSON.parse(run2.output);
    assert.strictEqual(
      parsed2.state_updated, false,
      'fs.existsSync() reported true here, masking the no-op (#3685)',
    );
    const roadmapAfter2 = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Stability across repeats: the flag must not alternate true/false on
    // successive no-op runs — pin a THIRD call to the same behavior.
    const run3 = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(run3.success, `third phase complete failed: ${run3.error}`);
    const stateAfter3 = fs.readFileSync(statePath, 'utf-8');
    const roadmapAfter3 = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal(stateAfter3, stateAfter2, 'STATE.md must remain byte-identical on a third no-op run');
    assert.equal(roadmapAfter3, roadmapAfter2, 'ROADMAP.md must remain byte-identical on a third no-op run');
    const parsed3 = JSON.parse(run3.output);
    assert.strictEqual(parsed3.roadmap_updated, false, 'roadmap_updated must stay false, not alternate, on repeat no-ops (#3685)');
    assert.strictEqual(parsed3.state_updated, false, 'state_updated must stay false, not alternate, on repeat no-ops (#3685)');
  });

  test('both write flags are true when the transaction genuinely rewrites (#3685)', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const roadmapBefore = fs.readFileSync(roadmapPath, 'utf-8');
    const stateBefore = fs.readFileSync(statePath, 'utf-8');

    const result = runGsdTools(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error}`);
    const parsed = JSON.parse(result.output);

    const roadmapAfter = fs.readFileSync(roadmapPath, 'utf-8');
    const stateAfter = fs.readFileSync(statePath, 'utf-8');

    assert.notEqual(roadmapAfter, roadmapBefore, 'precondition: ROADMAP.md content must actually change');
    assert.strictEqual(parsed.roadmap_updated, true, 'roadmap_updated must be true for a genuine rewrite');
    assert.notEqual(stateAfter, stateBefore, 'precondition: STATE.md content must actually change');
    assert.strictEqual(parsed.state_updated, true, 'state_updated must be true for a genuine rewrite');
  });

  test('roadmap_updated stays false when ROADMAP.md is absent (#3685)', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    // Deletes a single fixture FILE inside tmpDir (not the temp dir itself);
    // helpers.cleanup() is a directory-removal helper and cannot be used here.
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- single-file delete, not a directory
    fs.rmSync(path.join(tmpDir, '.planning', 'ROADMAP.md'));

    const result = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed without ROADMAP.md: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.roadmap_updated, false, 'roadmap_updated must be false when ROADMAP.md does not exist (#3685)');
  });

  test('state_updated stays false when STATE.md is absent (#3685)', () => {
    writePhaseCompleteVerificationGateFixture(tmpDir, 'passed');
    // Deletes a single fixture FILE inside tmpDir (not the temp dir itself);
    // helpers.cleanup() is a directory-removal helper and cannot be used here.
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- single-file delete, not a directory
    fs.rmSync(path.join(tmpDir, '.planning', 'STATE.md'));

    const result = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed without STATE.md: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.state_updated, false, 'state_updated must be false when STATE.md does not exist (#3685)');
  });
});

// #2648: phase.complete used to gate only on a single *-VERIFICATION.md status,
// so a phase could close "complete" while an arbitrary number of its plans had
// no completion record (confirmed production incident: 6/30 plans unexecuted,
// including the phase's entire final UI scope, with every signal green). The
// fix adds a fail-closed plan-coverage gate that refuses completion when any
// non-retired plan lacks a *-SUMMARY.md, naming the missing plans. A plan
// retired via machine-readable `status: superseded` frontmatter (#2349) is
// excluded from the gate so the legitimate lock/recovery pattern still works.
describe('phase complete plan-coverage gate (#2648)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // Build a phase-1 directory with a configurable set of plan/summary files and
  // a passed VERIFICATION (so the ONLY thing that could block completion is the
  // plan-coverage gate — isolating it from the #1522 verification gate). The
  // ROADMAP declares Phase 1 so completion has a phase to act on.
  function writePlanCoverageFixture(tmpDir, { plans, summaries, supersededPlans = [] }) {
    const planningDir = path.join(tmpDir, '.planning');
    const phase1Dir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phase1Dir, { recursive: true });

    fs.writeFileSync(
      path.join(planningDir, 'ROADMAP.md'),
      [
        '# Roadmap', '',
        '- [ ] Phase 1: Foundation', '',
        '### Phase 1: Foundation',
        '**Goal:** Setup', '**Plans:** 3 plans', '',
        '## Progress', '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 01. Foundation | 0/3 | Not started | - |', '',
      ].join('\n'),
    );

    // createTempProject() scaffolds .planning/phases but NOT STATE.md; write it
    // so the "ROADMAP/STATE unchanged on refusal" assertions have a file to read
    // (mirrors writePhaseCompleteVerificationGateFixture's STATE.md write above).
    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      [
        '# State', '',
        '**Current Phase:** 01',
        '**Current Phase Name:** Foundation',
        '**Status:** In progress',
        '**Current Plan:** 01-01',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working on phase 1', '',
      ].join('\n'),
    );

    for (const plan of plans) {
      const isSuperseded = supersededPlans.includes(plan);
      const body = isSuperseded
        ? ['---', 'status: superseded', '---', '', '# Plan (retired)', ''].join('\n')
        : ['# Plan', ''].join('\n');
      fs.writeFileSync(path.join(phase1Dir, `01-${plan}-PLAN.md`), body);
    }
    for (const summary of summaries) {
      fs.writeFileSync(path.join(phase1Dir, `01-${summary}-SUMMARY.md`), '# Summary\n');
    }
    // A passed VERIFICATION — so the verification gate (#1522) does NOT fire;
    // only the plan-coverage gate is under test.
    fs.writeFileSync(
      path.join(phase1Dir, '01-VERIFICATION.md'),
      ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
    );
  }

  test('blocks completion when plans lack summaries despite a passed verification', () => {
    // 3 plans, only 1 has a summary → 2 unsummarized. Verifier passed.
    // Pre-#2648 this completed silently; it must now refuse and name the gaps.
    writePlanCoverageFixture(tmpDir, {
      plans: ['01', '02', '03'],
      summaries: ['01'],
    });
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const beforeRoadmap = fs.readFileSync(roadmapPath, 'utf-8');
    const beforeState = fs.readFileSync(statePath, 'utf-8');

    const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);

    assert.equal(result.success, false, 'phase complete must fail when plans lack completion records (#2648)');
    const errorPayload = JSON.parse(result.error);
    assert.equal(errorPayload.reason, 'phase_plan_coverage_incomplete');
    assert.match(errorPayload.message, /2 plan\(s\) have no completion record/);
    // Names the missing plans (02 and 03), not a generic refusal.
    assert.match(errorPayload.message, /02/);
    assert.match(errorPayload.message, /03/);
    // Nothing mutated.
    assert.equal(fs.readFileSync(roadmapPath, 'utf-8'), beforeRoadmap);
    assert.equal(fs.readFileSync(statePath, 'utf-8'), beforeState);
  });

  test('a plan retired via status: superseded does not block completion', () => {
    // 3 plans, 1 summary. Plans 02 and 03 have no summary, BUT plan 03 is
    // explicitly retired (status: superseded, #2349). Only plan 02 is an
    // actionable gap → completion still refuses, naming ONLY 02, proving the
    // retired plan is excluded from the gate (the lock/recovery pattern is
    // preserved, the Goodhart hole is closed).
    writePlanCoverageFixture(tmpDir, {
      plans: ['01', '02', '03'],
      summaries: ['01'],
      supersededPlans: ['03'],
    });

    const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);

    assert.equal(result.success, false, 'phase 2 is still an unsummarized, non-retired gap');
    const errorPayload = JSON.parse(result.error);
    assert.equal(errorPayload.reason, 'phase_plan_coverage_incomplete');
    assert.match(errorPayload.message, /1 plan\(s\) have no completion record/);
    assert.match(errorPayload.message, /02/);
    // The retired plan 03 is NOT named as a gap.
    assert.doesNotMatch(errorPayload.message, /\b03\b/);
  });

  test('a fully-covered phase with a passed verification completes normally', () => {
    // Regression guard: the gate must not over-block a healthy phase where
    // every plan has a summary.
    writePlanCoverageFixture(tmpDir, {
      plans: ['01', '02', '03'],
      summaries: ['01', '02', '03'],
    });

    const result = runGsdTools(['phase', 'complete', '1'], tmpDir);

    assert.equal(result.success, true, `phase complete failed on a fully-covered phase: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.equal(out.completed_phase, '1');
  });

  // NOTE on the security-review B1 case (fail-closed on an UNREADABLE plan dir):
  // the gate defends it in code — it readdirSync's the phase dir and refuses on a
  // throw before scanPhasePlans' swallow-and-return-empty can make the gate pass
  // (src/phase.cts). It is NOT covered by a unit test here because there is no
  // cross-platform, root-safe way to construct it: any condition that makes the
  // phase dir unreadable to the gate's readdirSync ALSO makes findPhaseInternal
  // (which walks the parent phases/ dir) fail upstream with "Phase N not found"
  // before the gate runs, and the root-safe alternative to a zero-mode chmod
  // does not exist (root bypasses mode bits, so a mode-based test silently
  // passes with zero coverage in root Docker/CI — the documented reason the
  // repo forbids chmod-based IO-failure tests). The defensive code is cheap and correct; the
  // unreachable-path gap is recorded in 60-review.json.
});

describe('phase complete command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('marks phase complete and transitions to next', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation
- [ ] Phase 2: API

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Foundation\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 1\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.completed_phase, '1');
    assert.strictEqual(output.plans_executed, '1/1');
    assert.strictEqual(output.next_phase, '02');
    assert.strictEqual(output.is_last_phase, false);

    // Verify STATE.md updated
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('**Current Phase:** 02'), 'should advance to phase 02');
    assert.ok(state.includes('**Status:** Ready to plan'), 'status should be ready to plan');
    assert.ok(state.includes('**Current Plan:** Not started'), 'plan should be reset');

    // Verify ROADMAP checkbox
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('[x]'), 'phase should be checked off');
    assert.ok(roadmap.includes('completed'), 'completion date should be added');
  });

  // Phase 6 (#5007): phaseDisplayNameFromRoadmap migrated off its hand-rolled
  // `^#{2,4}\s*Phase\s+...` literal onto buildPhaseHeadingRegex, routed
  // through tokenizeHeadings first (the owner is anchored with no 'm' flag).
  // These three cases (single heading, multiple headings, no heading found)
  // are the design doc's "new — no pinning test found" ask for this site.
  test('#5007: next-phase display name resolves from a multi-heading ROADMAP (tokenize-first correctness)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation
- [ ] Phase 2: API
- [ ] Phase 3: Polish

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API

### Phase 3: Polish
**Goal:** Finish up
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Foundation\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 1\n`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      state.includes('**Current Phase Name:** API'),
      'next-phase display name must resolve to the SECOND heading (API), not the third or a stale value',
    );
  });

  test('#5007: next-phase display name falls back to the slug when no ROADMAP heading is found', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation
- [ ] Phase 2: Some Follow Up Work

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Foundation\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 1\n`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-some-follow-up-work'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      state.includes('**Current Phase Name:** some follow up work'),
      'no ### Phase 2 heading exists — falls back to phaseDisplayNameFromSlug (dashes -> spaces)',
    );
  });

  // #2067: the checkbox regex in cmdPhaseComplete used a greedy `.*` between
  // `]` and `Phase N`, so completing Phase 1 (already checked → idempotent
  // re-run) matched a LATER phase whose description merely mentioned "Phase 1".
  // Non-global replace then checked the wrong phase's box. The gap between `]`
  // and `Phase` must allow only whitespace / markdown emphasis.
  test('#2067 — completing a phase must not check a later phase whose description mentions it (idempotent re-run)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [x] **Phase 1: Core Feed & Posting** - first slice (completed 2025-01-01)
- [ ] **Phase 2: Polish & Edge Cases** - hardening (only as needed after Phase 1 verification)

### Phase 1: Core Feed & Posting
**Goal:** Ship feed
**Plans:** 1 plans

### Phase 2: Polish & Edge Cases
**Goal:** Harden
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Core Feed & Posting\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 1\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-core-feed-posting');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-polish-edge-cases'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // Phase 2's checkbox MUST remain unchecked — its description mentions
    // "Phase 1" but it is NOT the phase being completed.
    const phase2Line = roadmap.match(/^- \[([ x])\] \*\*Phase 2:.*$/m);
    assert.ok(phase2Line, 'Phase 2 line must still be present in ROADMAP');
    assert.strictEqual(phase2Line[1], ' ', 'Phase 2 checkbox must remain unchecked (#2067)');
    // Phase 1 must remain checked.
    const phase1Line = roadmap.match(/^- \[([ x])\] \*\*Phase 1:.*$/m);
    assert.ok(phase1Line, 'Phase 1 line must still be present in ROADMAP');
    assert.strictEqual(phase1Line[1], 'x', 'Phase 1 checkbox must remain checked (#2067)');
  });

  // #2067 companion: normal completion (Phase 1 unchecked) must still check
  // Phase 1 — and must NOT also check a later phase whose description mentions
  // Phase 1. Guards the tightened regex against over-restricting the happy path.
  test('#2067 — normal completion checks only the target phase when a later phase mentions it', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Core Feed & Posting** - first slice
- [ ] **Phase 2: Polish & Edge Cases** - hardening (only as needed after Phase 1 verification)

### Phase 1: Core Feed & Posting
**Goal:** Ship feed
**Plans:** 1 plans

### Phase 2: Polish & Edge Cases
**Goal:** Harden
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Core Feed & Posting\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 1\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-core-feed-posting');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-polish-edge-cases'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const phase1Line = roadmap.match(/^- \[([ x])\] \*\*Phase 1:.*$/m);
    assert.ok(phase1Line, 'Phase 1 line must still be present in ROADMAP');
    assert.strictEqual(phase1Line[1], 'x', 'Phase 1 checkbox must be checked');
    const phase2Line = roadmap.match(/^- \[([ x])\] \*\*Phase 2:.*$/m);
    assert.ok(phase2Line, 'Phase 2 line must still be present in ROADMAP');
    assert.strictEqual(phase2Line[1], ' ', 'Phase 2 checkbox must remain unchecked (#2067)');
  });

  test('#2012 — Progress row updated even when an earlier phase-numbered table precedes ## Progress', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 3: Build

### Phase 3: Build
**Goal:** Build stuff

## Requirements Coverage

| Phase | Requirements | Count |
|-------|-------------|-------|
| 3. Build | R-01 | 5 |

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 3. Build | v1.0 | 0/1 | Planned | - |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 03\n**Status:** In progress\n**Last Activity:** 2025-01-01\n`
    );

    const p3 = path.join(tmpDir, '.planning', 'phases', '03-build');
    fs.mkdirSync(p3, { recursive: true });
    fs.writeFileSync(path.join(p3, '03-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p3, '03-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // The Requirements coverage table row must be UNCHANGED (3 columns, not a Progress row).
    const reqRow = roadmap.match(/^\| 3\. Build \| R-01 \| 5 \|$/m);
    assert.ok(reqRow, 'Requirements coverage row must be untouched');

    // The Progress row must be updated to Complete with a date.
    const progressRow = roadmap.match(/^\| 3\. Build \| v1\.0 \| 1\/1 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/m);
    assert.ok(progressRow, 'Progress row must be updated to Complete with a date');
  });

  test('detects last phase in milestone', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n### Phase 1: Only Phase\n**Goal:** Everything\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-only-phase');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'should detect last phase');
    assert.strictEqual(output.next_phase, null, 'no next phase');

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('All phases complete'), 'status should be All phases complete');
  });

  // #1591: when the active milestone's phase checklist is wrapped in a
  // <details> block AND phases are written as `- [ ] Phase N:` checkbox list
  // items (not `### Phase N:` headings), phase.complete's next-phase enumerator
  // saw no further phases → is_last_phase=true, next_phase=null on a mid-
  // milestone phase, and STATE.md was wrongly marked "Milestone complete" with
  // total_phases decremented. extractCurrentMilestone correctly surfaces the
  // <details>-wrapped checklist; the defect was the heading-only phasePattern
  // at the isLastPhase enumerator not recognizing checkbox-list phase items.
  test('#1591: <details>-wrapped checkbox checklist — mid-milestone phase is NOT last', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# ROADMAP',
        '',
        '## Phases',
        '',
        '<details>',
        '<summary>✅ v1.0 First (Phases 1–3) — SHIPPED</summary>',
        '',
        '- [x] Phase 1: a',
        '- [x] Phase 2: b',
        '- [x] Phase 3: c',
        '',
        '</details>',
        '',
        '<details>',
        '<summary>🚀 v2.0 Second (Phases 36–38) — IN PLANNING</summary>',
        '',
        '- [x] Phase 36: first (completed)',
        '- [ ] Phase 37: second',
        '- [ ] Phase 38: third',
        '',
        '</details>',
        '',
        '## Backlog',
        '',
        '### Phase 999.1: future (BACKLOG)',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'milestone: v2.0',
        'milestone_name: Second',
        'current_phase: "36"',
        'status: executing',
        '---',
        '',
        '# GSD State',
        '',
        '**Current Phase:** 36',
        '**Status:** Executing Phase 36',
        '',
      ].join('\n')
    );
    // Only the COMPLETING phase (36) has a directory. Phases 37/38 exist only
    // as `- [ ]` checklist items in the ROADMAP — they are not yet started, so
    // they have no phase dirs. This is the @Azd325 scenario: the disk-based
    // next-phase resolver finds nothing, and the roadmap-enumeration fallback
    // (the heading-only phasePattern) is the only path that can find Phase 37.
    const d36 = path.join(tmpDir, '.planning', 'phases', '36-first');
    fs.mkdirSync(d36, { recursive: true });
    fs.writeFileSync(path.join(d36, '36-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(d36, '36-SUMMARY.md'), '# Summary\n');

    const result = runVerifiedPhaseComplete('phase complete 36', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);
    const output = JSON.parse(result.output);

    assert.strictEqual(
      output.is_last_phase,
      false,
      'Phase 36 of 36–38 must NOT be last — Phases 37/38 are still open `- [ ]` (#1591)',
    );
    assert.strictEqual(
      output.next_phase,
      '37',
      'next_phase must resolve to 37 from the <details>-wrapped checkbox checklist (#1591)',
    );

    // Cascade check: a wrong is_last_phase=true previously wrote "Milestone
    // complete" + decremented total_phases. With the fix, the milestone is
    // still in progress.
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      !/Milestone complete|All phases complete/i.test(state),
      'a mid-milestone phase must not flip STATE.md to milestone-complete (#1591)',
    );
  });

  // #1591 (bold-checklist follow-up): the roadmap TEMPLATE emits checklist rows
  // in the canonical BOLD form `- [ ] **Phase N: Name**`. The initial checkbox
  // broadening only matched the un-bolded `- [ ] Phase N:` shape, so the exact
  // <details>-wrapped bold template still fell through to is_last_phase=true.
  // Guard the canonical bold form explicitly.
  test('#1591: <details>-wrapped BOLD checkbox checklist — mid-milestone phase is NOT last', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# ROADMAP',
        '',
        '## Phases',
        '',
        '<details>',
        '<summary>🚀 v2.0 Second (Phases 36–38) — IN PLANNING</summary>',
        '',
        '- [x] **Phase 36: first (completed)** - done',
        '- [ ] **Phase 37: second** - one-line description',
        '- [ ] **Phase 38: third** - one-line description',
        '',
        '</details>',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'milestone: v2.0',
        'milestone_name: Second',
        'current_phase: "36"',
        'status: executing',
        '---',
        '',
        '# GSD State',
        '',
        '**Current Phase:** 36',
        '**Status:** Executing Phase 36',
        '',
      ].join('\n')
    );
    // Only Phase 36 has a directory; 37/38 are bold `- [ ]` checklist rows only.
    const d36 = path.join(tmpDir, '.planning', 'phases', '36-first');
    fs.mkdirSync(d36, { recursive: true });
    fs.writeFileSync(path.join(d36, '36-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(d36, '36-SUMMARY.md'), '# Summary\n');

    const result = runVerifiedPhaseComplete('phase complete 36', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);
    const output = JSON.parse(result.output);

    assert.strictEqual(
      output.is_last_phase,
      false,
      'Phase 36 of 36–38 must NOT be last with the canonical BOLD checklist (#1591)',
    );
    assert.strictEqual(
      output.next_phase,
      '37',
      'next_phase must resolve to 37 from the BOLD `- [ ] **Phase N: ...**` checklist (#1591)',
    );

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      !/Milestone complete|All phases complete/i.test(state),
      'a mid-milestone phase must not flip STATE.md to milestone-complete — bold checklist (#1591)',
    );
  });

  // #1752: the #1591 follow-up — when phase.complete wrongly returned
  // is_last_phase=true on a <details>-wrapped mid-milestone checklist, the
  // milestone-complete cascade also DECREMENTED progress.total_phases (e.g.
  // 8 -> 7) and flipped status. Same root cause, distinct symptom. With the
  // #1591 fix (is_last_phase=false), the decrement must not occur: with all 8
  // phase dirs on disk, total_phases stays 8 and status does not flip.
  test('#1752: <details>-wrapped checklist — total_phases is NOT decremented on a mid-milestone phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# ROADMAP',
        '',
        '## Phases',
        '',
        '<details>',
        '<summary>✅ v1.0 First (Phases 1–3) — SHIPPED</summary>',
        '',
        '- [x] Phase 1: a',
        '- [x] Phase 2: b',
        '- [x] Phase 3: c',
        '',
        '</details>',
        '',
        '<details>',
        '<summary>🚀 v2.0 Second (Phases 36–43) — IN PLANNING</summary>',
        '',
        '- [x] Phase 36: first (completed)',
        '- [ ] Phase 37: second',
        '- [ ] Phase 38: third',
        '- [ ] Phase 39: fourth',
        '',
        '</details>',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'milestone: v2.0',
        'milestone_name: Second',
        'current_phase: "36"',
        'status: executing',
        'progress:',
        '  total_phases: 8',
        '  completed_phases: 5',
        '  percent: 62',
        '---',
        '',
        '# GSD State',
        '',
        '**Current Phase:** 36',
        '**Status:** Executing Phase 36',
        '',
      ].join('\n')
    );
    // All 8 phase dirs on disk (Phases 36–43) so the disk count is 8 — the
    // reporter's real state. Before the #1591 fix, phase.complete 36 returned
    // is_last_phase=true (no Phase 37+ heading match) and the milestone-complete
    // path DECREMENTED total_phases 8 -> 7.
    const names = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth'];
    for (let i = 0; i < 8; i++) {
      const num = String(36 + i);
      const d = path.join(tmpDir, '.planning', 'phases', `${num}-${names[i]}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, `${num}-PLAN.md`), '# Plan\n');
      // #2648: phase.complete now refuses when a non-retired plan has no matching
      // *-SUMMARY.md. This test's concern is the total_phases-decrement cascade,
      // not plan coverage, so give each phase's plan a summary to keep it
      // fully-covered and isolate the #1752 behavior under test.
      fs.writeFileSync(path.join(d, `${num}-SUMMARY.md`), '# Summary\n');
    }

    const result = runVerifiedPhaseComplete('phase complete 36', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, false, 'is_last_phase must be false (#1752 cascade root)');

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      !/Milestone complete|All phases complete/i.test(state),
      'a mid-milestone phase must not flip STATE.md to milestone-complete (#1752)',
    );
    const tpMatch = state.match(/total_phases:\s*(\d+)/);
    assert.ok(tpMatch, 'STATE.md must carry a total_phases value after phase.complete');
    assert.notStrictEqual(
      parseInt(tpMatch[1], 10),
      7,
      'total_phases must NOT be decremented to 7 — the #1752 cascade of the false is_last_phase',
    );
  });

  test('updates REQUIREMENTS.md traceability when phase completes', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** AUTH-01, AUTH-02
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API
**Requirements:** API-01
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

### Authentication

- [ ] **AUTH-01**: User can sign up with email
- [ ] **AUTH-02**: User can log in
- [ ] **AUTH-03**: User can reset password

### API

- [ ] **API-01**: REST endpoints

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | Pending |
| AUTH-02 | Phase 1 | Pending |
| AUTH-03 | Phase 2 | Pending |
| API-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');

    // Checkboxes updated for phase 1 requirements
    assert.ok(req.includes('- [x] **AUTH-01**'), 'AUTH-01 checkbox should be checked');
    assert.ok(req.includes('- [x] **AUTH-02**'), 'AUTH-02 checkbox should be checked');
    // Other requirements unchanged
    assert.ok(req.includes('- [ ] **AUTH-03**'), 'AUTH-03 should remain unchecked');
    assert.ok(req.includes('- [ ] **API-01**'), 'API-01 should remain unchecked');

    // Traceability table updated
    assert.ok(req.includes('| AUTH-01 | Phase 1 | Complete |'), 'AUTH-01 status should be Complete');
    assert.ok(req.includes('| AUTH-02 | Phase 1 | Complete |'), 'AUTH-02 status should be Complete');
    assert.ok(req.includes('| AUTH-03 | Phase 2 | Pending |'), 'AUTH-03 should remain Pending');
    assert.ok(req.includes('| API-01 | Phase 2 | Pending |'), 'API-01 should remain Pending');
  });

  // Phase 6 (#5007): phaseSectionMatch (the Requirements-citation section
  // extractor feeding cmdPhaseComplete) migrated off its hand-rolled
  // `#{2,4}\s*Phase\s+` literal (which appeared TWICE in this source — the
  // main capture prefix AND the to-next-heading lookahead — onto one
  // phaseHeadingPrefixSrcFor composition reused for both. Boundary case: an
  // EMPTY section body (heading immediately followed by the next heading,
  // no Requirements field at all) must not error and must simply skip the
  // citation scan.
  test('#5007: phase complete tolerates an empty phase section body (heading immediately followed by next heading)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth
### Phase 1: Auth
### Phase 2: API
**Goal:** Build API
**Requirements:** API-01
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

### API

- [ ] **API-01**: REST endpoints

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| API-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    // No AUTH-* requirement exists to cite (phase 1 has no Requirements field
    // at all) — the empty-body match must not throw and must not touch
    // Phase 2's own (unrelated) API-01 row.
    assert.ok(req.includes('| API-01 | Phase 2 | Pending |'), 'unrelated phase 2 requirement must stay untouched');
  });

  test('#2245 F1: phase complete traceability write is not fooled by an earlier Out of Scope table', () => {
    // Same class as the milestone.cts F1 regression: the shipped requirements
    // template puts an `## Out of Scope` table (`| Feature | Reason |`, no
    // Status column) BEFORE `## Traceability` — an unscoped updateTableCell
    // call binds to the FIRST table in the file (Out of Scope) and silently
    // fails, leaving the Traceability row unflipped while the checkbox still
    // flips and the command reports requirements_updated:true.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** AUTH-01
**Plans:** 1 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

### Authentication

- [ ] **AUTH-01**: User can sign up with email

## Out of Scope

| Feature | Reason |
|---------|--------|
| Foo | Bar |

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('- [x] **AUTH-01**'), 'AUTH-01 checkbox should be checked');
    assert.ok(req.includes('| AUTH-01 | Phase 1 | Complete |'),
      'the Traceability row (not the Out of Scope table) must be flipped to Complete');
    assert.ok(req.includes('| Foo | Bar |'), 'the Out of Scope table must be left untouched');
  });

  test('handles requirements with bracket format [REQ-01, REQ-02]', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** [AUTH-01, AUTH-02]
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API
**Requirements:** [API-01]
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

### Authentication

- [ ] **AUTH-01**: User can sign up with email
- [ ] **AUTH-02**: User can log in
- [ ] **AUTH-03**: User can reset password

### API

- [ ] **API-01**: REST endpoints

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | Pending |
| AUTH-02 | Phase 1 | Pending |
| AUTH-03 | Phase 2 | Pending |
| API-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');

    // Checkboxes updated for phase 1 requirements (brackets stripped)
    assert.ok(req.includes('- [x] **AUTH-01**'), 'AUTH-01 checkbox should be checked');
    assert.ok(req.includes('- [x] **AUTH-02**'), 'AUTH-02 checkbox should be checked');
    // Other requirements unchanged
    assert.ok(req.includes('- [ ] **AUTH-03**'), 'AUTH-03 should remain unchecked');
    assert.ok(req.includes('- [ ] **API-01**'), 'API-01 should remain unchecked');

    // Traceability table updated
    assert.ok(req.includes('| AUTH-01 | Phase 1 | Complete |'), 'AUTH-01 status should be Complete');
    assert.ok(req.includes('| AUTH-02 | Phase 1 | Complete |'), 'AUTH-02 status should be Complete');
    assert.ok(req.includes('| AUTH-03 | Phase 2 | Pending |'), 'AUTH-03 should remain Pending');
    assert.ok(req.includes('| API-01 | Phase 2 | Pending |'), 'API-01 should remain Pending');
  });

  test('handles phase with no requirements mapping', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Setup

### Phase 1: Setup
**Goal:** Project setup (no requirements)
**Plans:** 1 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

- [ ] **REQ-01**: Some requirement

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // REQUIREMENTS.md should be unchanged
    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('- [ ] **REQ-01**'), 'REQ-01 should remain unchecked');
    assert.ok(req.includes('| REQ-01 | Phase 2 | Pending |'), 'REQ-01 should remain Pending');
  });

  test('handles missing REQUIREMENTS.md gracefully', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation
**Requirements:** REQ-01

### Phase 1: Foundation
**Goal:** Setup
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command should succeed even without REQUIREMENTS.md: ${result.error}`);
  });

  test('returns requirements_updated field in result', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** AUTH-01
**Plans:** 1 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

- [ ] **AUTH-01**: User can sign up

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.requirements_updated, true, 'requirements_updated should be true');
  });

  test('handles In Progress status in traceability table', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** AUTH-01, AUTH-02
**Plans:** 1 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

- [ ] **AUTH-01**: User can sign up
- [ ] **AUTH-02**: User can log in

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | In Progress |
| AUTH-02 | Phase 1 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('| AUTH-01 | Phase 1 | Complete |'), 'In Progress should become Complete');
    assert.ok(req.includes('| AUTH-02 | Phase 1 | Complete |'), 'Pending should become Complete');
  });

  test('scoped regex does not cross phase boundaries', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Setup
- [ ] Phase 2: Auth

### Phase 1: Setup
**Goal:** Project setup
**Plans:** 1 plans

### Phase 2: Auth
**Goal:** User authentication
**Requirements:** AUTH-01
**Plans:** 0 plans
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

- [ ] **AUTH-01**: User can sign up

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Setup\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-auth'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // Phase 1 has no Requirements field, so Phase 2's AUTH-01 should NOT be updated
    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('- [ ] **AUTH-01**'), 'AUTH-01 should remain unchecked (belongs to Phase 2)');
    assert.ok(req.includes('| AUTH-01 | Phase 2 | Pending |'), 'AUTH-01 should remain Pending (belongs to Phase 2)');
  });

  test('handles multi-level decimal phase without regex crash', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [x] Phase 3: Lorem
- [x] Phase 3.2: Ipsum
- [ ] Phase 3.2.1: Dolor Sit
- [ ] Phase 4: Amet

### Phase 3: Lorem
**Goal:** Setup
**Plans:** 1/1 plans complete
**Requirements:** LOR-01

### Phase 3.2: Ipsum
**Goal:** Build
**Plans:** 1/1 plans complete
**Requirements:** IPS-01

### Phase 03.2.1: Dolor Sit Polish (INSERTED)
**Goal:** Polish
**Plans:** 1/1 plans complete

### Phase 4: Amet
**Goal:** Deliver
**Requirements:** AMT-01: Filter items by category with AND logic (items matching ALL selected categories)
`
    );

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

- [ ] **LOR-01**: Lorem database schema
- [ ] **IPS-01**: Ipsum rendering engine
- [ ] **AMT-01**: Filter items by category
`
    );

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State

**Current Phase:** 03.2.1
**Current Phase Name:** Dolor Sit Polish
**Status:** Execution complete
**Current Plan:** 03.2.1-01
**Last Activity:** 2025-01-01
**Last Activity Description:** Working
`
    );

    const p32 = path.join(tmpDir, '.planning', 'phases', '03.2-ipsum');
    const p321 = path.join(tmpDir, '.planning', 'phases', '03.2.1-dolor-sit');
    const p4 = path.join(tmpDir, '.planning', 'phases', '04-amet');
    fs.mkdirSync(p32, { recursive: true });
    fs.mkdirSync(p321, { recursive: true });
    fs.mkdirSync(p4, { recursive: true });
    fs.writeFileSync(path.join(p321, '03.2.1-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p321, '03.2.1-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 03.2.1', tmpDir);
    assert.ok(result.success, `Command should not crash on regex metacharacters: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('- [ ] **AMT-01**'), 'AMT-01 should remain unchanged');
  });

  test('preserves Milestone column in 5-column progress table', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Foundation | v1.0 | 0/1 | Planned |  |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses ROADMAP.md the test itself wrote via a fixed fixture string, bounded, not adversarial input
    const rowMatch = roadmap.match(/^\|[^\r\n]*1\. Foundation[^\r\n]*$/m);
    assert.ok(rowMatch, 'table row should exist');
    const cells = rowMatch[0].split('|').slice(1, -1).map(c => c.trim());
    assert.strictEqual(cells.length, 5, 'should have 5 columns');
    assert.strictEqual(cells[1], 'v1.0', 'Milestone column should be preserved');
    assert.ok(cells[3].includes('Complete'), 'Status column should be Complete');
  });

  test('updates STATE.md with plain format fields (no bold)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Only\n**Goal:** Test\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\nPhase: 1 of 1 (Only)\nStatus: In progress\nPlan: 01-01\nLast Activity: 2025-01-01\nLast Activity Description: Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-only');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('All phases complete'), 'plain Status field should be updated');
    assert.ok(state.includes('Not started'), 'plain Plan field should be updated');
    // Verify compound format preserved
    assert.ok(state.match(/Phase:.*of\s+1/), 'should preserve "of N" in compound Phase format');
  });

  test('updates Plans Complete column in 4-column progress table', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation
- [ ] Phase 2: API

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 1. Foundation | 0/1 | Not started | - |
| 2. API | 0/1 | Not started | - |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses ROADMAP.md the test itself wrote via a fixed fixture string, bounded, not adversarial input
    const rowMatch = roadmap.match(/^\|[^\r\n]*1\. Foundation[^\r\n]*$/m);
    assert.ok(rowMatch, 'table row should exist');
    const cells = rowMatch[0].split('|').slice(1, -1).map(c => c.trim());
    assert.strictEqual(cells.length, 4, 'should have 4 columns');
    assert.strictEqual(cells[1], '1/1', 'Plans Complete column should be updated to 1/1');
    assert.ok(cells[2].includes('Complete'), 'Status column should be Complete');
  });

  test('updates Plans Complete column in 5-column progress table', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 1 plans

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Foundation | v1.0 | 0/1 | Planned |  |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses ROADMAP.md the test itself wrote via a fixed fixture string, bounded, not adversarial input
    const rowMatch = roadmap.match(/^\|[^\r\n]*1\. Foundation[^\r\n]*$/m);
    assert.ok(rowMatch, 'table row should exist');
    const cells = rowMatch[0].split('|').slice(1, -1).map(c => c.trim());
    assert.strictEqual(cells.length, 5, 'should have 5 columns');
    assert.strictEqual(cells[2], '1/1', 'Plans Complete column should be updated to 1/1');
    assert.ok(cells[3].includes('Complete'), 'Status column should be Complete');
  });

  test('marks plan-level checkboxes on phase complete', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md \u2014 Schema migration
- [ ] 01-02-PLAN.md \u2014 Auth setup
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-02\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(p1, '01-02-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-02-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('[x] 01-01-PLAN.md'), 'plan 01-01 checkbox should be checked');
    assert.ok(roadmap.includes('[x] 01-02-PLAN.md'), 'plan 01-02 checkbox should be checked');
    assert.ok(!roadmap.includes('[ ] 01-01-PLAN.md'), 'plan 01-01 should not remain unchecked');
    assert.ok(!roadmap.includes('[ ] 01-02-PLAN.md'), 'plan 01-02 should not remain unchecked');
  });

  test('marks bold-wrapped plan-level checkboxes on phase complete', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Foundation

### Phase 1: Foundation
**Goal:** Setup
**Plans:** 2 plans

Plans:
- [ ] **01-01**: Schema migration
- [ ] **01-02**: Auth setup
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-02\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(p1, '01-02-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-02-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('[x] **01-01**'), 'bold plan 01-01 checkbox should be checked');
    assert.ok(roadmap.includes('[x] **01-02**'), 'bold plan 01-02 checkbox should be checked');
    assert.ok(!roadmap.includes('[ ] **01-01**'), 'bold plan 01-01 should not remain unchecked');
    assert.ok(!roadmap.includes('[ ] **01-02**'), 'bold plan 01-02 should not remain unchecked');
  });

  // ADR-5057 §6 (Phase 13, #5217): the per-plan flip is a bullet mutation
  // routed through updateBullet — the first matching BULLET, never a fenced
  // example or a mid-line mention that happens to come earlier in the section.
  test('flips the real plan bullet, not an earlier fenced example or mid-line mention', () => {
    const FENCED = '- [ ] 01-01-PLAN.md (fenced example)';
    const MENTION = 'Note: see - [ ] 01-01-PLAN.md mentioned mid-line';
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '- [ ] Phase 1: Foundation',
        '',
        '### Phase 1: Foundation',
        '**Goal:** Setup',
        '**Plans:** 1 plan',
        '',
        MENTION,
        '```',
        FENCED,
        '```',
        '- [ ] 01-01-PLAN.md real',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`,
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const lines = splitLines(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8'));
    assert.ok(lines.includes(MENTION), 'a mid-line mention is not a bullet and stays untouched');
    assert.ok(lines.includes(FENCED), 'a fenced example bullet stays untouched');
    assert.ok(lines.includes('- [x] 01-01-PLAN.md real'), 'the real plan bullet is flipped');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// comparePhaseNum and normalizePhaseName (imported directly)
// ─────────────────────────────────────────────────────────────────────────────

const { comparePhaseNum, normalizePhaseName } = require('../gsd-core/bin/lib/phase-id.cjs');

describe('comparePhaseNum', () => {
  test('sorts integer phases numerically', () => {
    assert.ok(comparePhaseNum('2', '10') < 0);
    assert.ok(comparePhaseNum('10', '2') > 0);
    assert.strictEqual(comparePhaseNum('5', '5'), 0);
  });

  test('sorts decimal phases correctly', () => {
    assert.ok(comparePhaseNum('12', '12.1') < 0);
    assert.ok(comparePhaseNum('12.1', '12.2') < 0);
    assert.ok(comparePhaseNum('12.2', '13') < 0);
  });

  test('sorts letter-suffix phases correctly', () => {
    assert.ok(comparePhaseNum('12', '12A') < 0);
    assert.ok(comparePhaseNum('12A', '12B') < 0);
    assert.ok(comparePhaseNum('12B', '13') < 0);
  });

  test('sorts hybrid phases correctly', () => {
    assert.ok(comparePhaseNum('12A', '12A.1') < 0);
    assert.ok(comparePhaseNum('12A.1', '12A.2') < 0);
    assert.ok(comparePhaseNum('12A.2', '12B') < 0);
  });

  test('handles full sort order', () => {
    const phases = ['13', '12B', '12A.2', '12', '12.1', '12A', '12A.1', '12.2'];
    phases.sort(comparePhaseNum);
    assert.deepStrictEqual(phases, ['12', '12.1', '12.2', '12A', '12A.1', '12A.2', '12B', '13']);
  });

  test('handles directory names with slugs', () => {
    const dirs = ['13-deploy', '12B-hotfix', '12A.1-bugfix', '12-foundation', '12.1-inserted', '12A-split'];
    dirs.sort(comparePhaseNum);
    assert.deepStrictEqual(dirs, [
      '12-foundation', '12.1-inserted', '12A-split', '12A.1-bugfix', '12B-hotfix', '13-deploy'
    ]);
  });

  test('case insensitive letter matching', () => {
    assert.ok(comparePhaseNum('12a', '12B') < 0);
    assert.ok(comparePhaseNum('12A', '12b') < 0);
    assert.strictEqual(comparePhaseNum('12a', '12A'), 0);
  });

  test('sorts multi-level decimal phases correctly', () => {
    assert.ok(comparePhaseNum('3.2', '3.2.1') < 0);
    assert.ok(comparePhaseNum('3.2.1', '3.2.2') < 0);
    assert.ok(comparePhaseNum('3.2.1', '3.3') < 0);
    assert.ok(comparePhaseNum('3.2.1', '4') < 0);
    assert.strictEqual(comparePhaseNum('3.2.1', '3.2.1'), 0);
  });

  test('falls back to localeCompare for non-phase strings', () => {
    const result = comparePhaseNum('abc', 'def');
    assert.strictEqual(typeof result, 'number');
  });
});

describe('normalizePhaseName', () => {
  test('pads single-digit integers', () => {
    assert.strictEqual(normalizePhaseName('3'), '03');
    assert.strictEqual(normalizePhaseName('12'), '12');
  });

  test('handles decimal phases', () => {
    assert.strictEqual(normalizePhaseName('3.1'), '03.1');
    assert.strictEqual(normalizePhaseName('12.2'), '12.2');
  });

  test('handles letter-suffix phases', () => {
    assert.strictEqual(normalizePhaseName('3A'), '03A');
    assert.strictEqual(normalizePhaseName('12B'), '12B');
  });

  test('handles hybrid phases', () => {
    assert.strictEqual(normalizePhaseName('3A.1'), '03A.1');
    assert.strictEqual(normalizePhaseName('12A.2'), '12A.2');
  });

  test('preserves letter case', () => {
    assert.strictEqual(normalizePhaseName('3a'), '03a');
    assert.strictEqual(normalizePhaseName('12b.1'), '12b.1');
  });

  test('handles multi-level decimal phases', () => {
    assert.strictEqual(normalizePhaseName('3.2.1'), '03.2.1');
    assert.strictEqual(normalizePhaseName('12.3.4'), '12.3.4');
  });

  test('returns non-matching input unchanged', () => {
    assert.strictEqual(normalizePhaseName('abc'), 'abc');
  });
});

describe('letter-suffix phase sorting', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('lists letter-suffix phases in correct order', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '12-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '12.1-inserted'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '12A-split'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '12A.1-bugfix'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '12B-hotfix'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '13-deploy'), { recursive: true });

    const result = runGsdTools('phases list', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.directories,
      ['12-foundation', '12.1-inserted', '12A-split', '12A.1-bugfix', '12B-hotfix', '13-deploy'],
      'letter-suffix phases should sort correctly'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// milestone-scoped next-phase in phase complete
// ─────────────────────────────────────────────────────────────────────────────

// #6170: `phase complete` keeps the prose in the Progress table's Status cell. It rewrites a leading
// status token to Complete and keeps the tail, prefixes token-less prose with `Complete - `, and leaves
// a cell that already reads Complete (or Completed) byte-identical. `roadmap update-plan-progress` shares
// the token rewrite, so the two verbs agree on the same cell.
describe('#6170: phase complete keeps the Status cell prose', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-6170-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const roadmapWith = (statusCell) => [
    '# Roadmap',
    '',
    '- [ ] Phase 1: Foundation',
    '',
    '### Phase 1: Foundation',
    '**Goal:** Setup',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '| --- | --- | --- | --- |',
    `| 1. Foundation | 0/1 | ${statusCell} | - |`,
    '',
  ].join('\n');

  function seed(statusCell) {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmapWith(statusCell));
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\n**Current Phase:** 01\n**Status:** In progress\n');
    const p1 = path.join(planning, 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
  }

  const statusCellOf = (roadmapText) => {
    const row = roadmapText.split('\n').find((l) => l.startsWith('| 1. Foundation'));
    return row.split(/(?<!\\)\|/)[3];
  };
  const rawStatusAfterComplete = (statusCell) => {
    seed(statusCell);
    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return statusCellOf(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8'));
  };
  const statusAfterComplete = (statusCell) => rawStatusAfterComplete(statusCell).trim();

  // Rows tagged `control` also pass on the base (they pin behavior the fix must not move); the rest fail there.
  const SHAPES = [
    ['In Progress - waiting on sign-off (decided 2026-11-01)', 'Complete - waiting on sign-off (decided 2026-11-01)', false],
    ['Waiting on sign-off', 'Complete - Waiting on sign-off', false],
    ['-', 'Complete', true],
    ['In Progress', 'Complete', true],
    ['Complete - signed off by reviewer', 'Complete - signed off by reviewer', true],
    // Addendum (maintainer ruling 2026-11-13): `Completed` counts as the Complete token and stays as written.
    ['Completed', 'Completed', false],
    ['COMPLETED - signed off', 'COMPLETED - signed off', false],
    ['Deferred - x', 'Complete - x', false],
    ['complete - x', 'Complete - x', false],
  ];
  for (const [before, after, control] of SHAPES) {
    test(`${control ? '(control) ' : ''}Status cell "${before}" becomes "${after}", and the written cell reads Complete`, () => {
      const written = statusAfterComplete(before);
      assert.equal(written, after);
      assert.equal(parseRoadmapStatusCell(written), WIRE_STATUS.COMPLETE, 'read-back: the progress counters count the phase as complete');
    });
  }

  test('(control) an empty Status cell becomes Complete, padded as before', () => {
    assert.equal(rawStatusAfterComplete(''), ' Complete    ');
  });

  test('(control) a cell already reading Complete stays byte-identical, padding included (#5165)', () => {
    assert.equal(rawStatusAfterComplete('Complete'), ' Complete ');
  });

  test('a bare COMPLETE is re-spelled and re-padded: case normalization is accepted (#6170 addendum)', () => {
    assert.equal(rawStatusAfterComplete('COMPLETE'), ' Complete    ');
  });

  test('prose containing a pipe stays escaped', () => {
    assert.equal(statusAfterComplete('Planned - waiting on the A \\| B crate decision'), 'Complete - waiting on the A \\| B crate decision');
    assert.equal(statusAfterComplete('A \\| B pending'), 'Complete - A \\| B pending');
  });

  test('re-running phase complete leaves the Status cell as the first run wrote it', () => {
    seed('In Progress - waiting on sign-off');
    assert.ok(runVerifiedPhaseComplete('phase complete 1', tmpDir).success);
    const first = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal(statusCellOf(first).trim(), 'Complete - waiting on sign-off', 'the first run kept the prose');
    assert.ok(runVerifiedPhaseComplete('phase complete 1', tmpDir).success);
    const second = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal(statusCellOf(second), statusCellOf(first));
  });

  // Token-less prose is the `Complete - <prose>` arm, the one the maintainer ruled on: generate prose that
  // starts with a word that is no token (`Completeness`, `Planning`, ...) and carries `|`, `\` and dashes.
  test('property: token-less prose becomes `Complete - <prose>`, reads Complete, and a re-run changes nothing', () => {
    const word = fc.constantFrom('Waiting', 'Completeness', 'Planning', 'Deferredx', 'Blocked', 'TBD', 'See');
    const rest = fc.stringMatching(/^[A-Za-z0-9 ,.()/;:|\\-]{0,24}$/);
    fc.assert(fc.property(word, rest, (w, r) => {
      const prose = `${w} ${r}`.trim();
      // `statusCell` is the file text: `|` and `\` are escaped in it, as updateTableCell reads them.
      const fileText = prose.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
      const first = statusAfterComplete(fileText);
      assert.equal(first, `Complete - ${fileText}`);
      assert.equal(parseRoadmapStatusCell(first), WIRE_STATUS.COMPLETE);
      assert.equal(runVerifiedPhaseComplete('phase complete 1', tmpDir).success, true);
      const again = statusCellOf(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8')).trim();
      assert.equal(again, first, 're-run is a no-op');
    }), { numRuns: 12, seed: 42 });
  });

  // Parity: for a cell with a token, a dash or nothing, both verbs reach the same Status cell, padding included.
  // Rows tagged `control` also pass on the base.
  for (const [cell, control] of [['In Progress - waiting on sign-off', false], ['Planned', true], ['Not started - blocked', false], ['-', true], ['', true]]) {
    test(`${control ? '(control) ' : ''}parity: phase complete and roadmap update-plan-progress agree on "${cell}"`, () => {
      const viaComplete = rawStatusAfterComplete(cell);

      seed(cell);
      fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '01-foundation', '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n');
      const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      assert.equal(JSON.parse(result.output).status, 'Complete', 'fixture: update-plan-progress reports Complete');
      const viaProgress = statusCellOf(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8'));

      assert.equal(viaComplete, viaProgress);
    });
  }

  test('(control) update-plan-progress leaves a Completed cell as written, as it did before Completed was a token', () => {
    seed('Completed - signed off');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '01-foundation', '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n');
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.equal(statusCellOf(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8')), ' Completed - signed off ');
  });
});

describe('phase complete milestone-scoped next-phase', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('finds next phase within milestone, ignoring prior milestone dirs', () => {
    // ROADMAP lists phases 5-6 (current milestone v2.0)
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '## Roadmap v2.0: Release',
        '',
        '- [ ] Phase 5: Auth',
        '- [ ] Phase 6: Dashboard',
        '',
        '### Phase 5: Auth',
        '**Goal:** Add authentication',
        '**Plans:** 1 plans',
        '',
        '### Phase 6: Dashboard',
        '**Goal:** Build dashboard',
      ].join('\n')
    );

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n**Current Phase:** 05\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 05-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n'
    );

    // Disk has dirs 01-06 (01-04 completed from prior milestone)
    for (let i = 1; i <= 4; i++) {
      const padded = String(i).padStart(2, '0');
      const phaseDir = path.join(tmpDir, '.planning', 'phases', `${padded}-old-phase`);
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, `${padded}-01-PLAN.md`), '# Plan');
      fs.writeFileSync(path.join(phaseDir, `${padded}-01-SUMMARY.md`), '# Summary');
    }

    // Phase 5 — completing this one
    const p5 = path.join(tmpDir, '.planning', 'phases', '05-auth');
    fs.mkdirSync(p5, { recursive: true });
    fs.writeFileSync(path.join(p5, '05-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p5, '05-01-SUMMARY.md'), '# Summary');

    // Phase 6 — next phase in milestone
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '06-dashboard'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, false, 'should NOT be last phase — phase 6 is in milestone');
    assert.strictEqual(output.next_phase, '06', 'next phase should be 06');
  });

  test('detects last phase when only milestone phases are considered', () => {
    // ROADMAP lists only phase 5 (current milestone)
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '## Roadmap v2.0: Release',
        '',
        '### Phase 5: Auth',
        '**Goal:** Add authentication',
        '**Plans:** 1 plans',
      ].join('\n')
    );

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n**Current Phase:** 05\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 05-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n'
    );

    // Disk has dirs 01-06 but only 5 is in ROADMAP
    for (let i = 1; i <= 6; i++) {
      const padded = String(i).padStart(2, '0');
      const phaseDir = path.join(tmpDir, '.planning', 'phases', `${padded}-phase-${i}`);
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, `${padded}-01-PLAN.md`), '# Plan');
      fs.writeFileSync(path.join(phaseDir, `${padded}-01-SUMMARY.md`), '# Summary');
    }

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // Without the fix, dirs 06 on disk would make is_last_phase=false
    // With the fix, only phase 5 is in milestone, so it IS the last phase
    assert.strictEqual(output.is_last_phase, true, 'should be last phase — only phase 5 is in milestone');
    assert.strictEqual(output.next_phase, null, 'no next phase in milestone');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #2028 — phase.complete milestone-end inference + workstream root-fallback guard
// ─────────────────────────────────────────────────────────────────────────────

describe('#2028 — phase complete milestone-end + workstream guard', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // A complement phase numbered AFTER Phase 9 but executed first. Completing the
  // numerically-highest phase must not read as milestone-end while a lower phase
  // is still outstanding (the isLastPhase blocks only checked for HIGHER phases).
  test('does NOT stamp "All phases complete" when a lower-numbered phase is still outstanding', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n- [ ] Phase 9: Introspection\n- [ ] Phase 10: Complement\n\n### Phase 9: Introspection\n**Goal:** baseline\n\n### Phase 10: Complement\n**Goal:** complement\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 10\n**Status:** In progress\n**Current Plan:** 10-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );
    const p10 = path.join(tmpDir, '.planning', 'phases', '10-complement');
    fs.mkdirSync(p10, { recursive: true });
    fs.writeFileSync(path.join(p10, '10-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p10, '10-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 10', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.is_last_phase,
      false,
      'Phase 10 is numerically highest but Phase 9 is outstanding → not milestone-end',
    );
    // The outstanding lower phase IS the real next actionable item — STATE.md must
    // advance to it (the gap), not park on the just-completed Phase 10.
    assert.strictEqual(String(Number(output.next_phase)), '9', 'next_phase should point at the outstanding Phase 9');

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(
      !/Milestone complete|All phases complete/i.test(state),
      'STATE.md must NOT flip to milestone-complete while a lower phase is outstanding',
    );
    assert.ok(/Ready to plan/i.test(state), 'status should be "Ready to plan"');
    assert.match(
      state,
      /\*\*Current Phase:\*\*\s*0*9\b/,
      'Current Phase must advance to the outstanding Phase 9, not stay on the completed Phase 10',
    );
    assert.doesNotMatch(
      state,
      /\*\*Current Phase:\*\*\s*10\b/,
      'Current Phase must NOT remain on the just-completed Phase 10',
    );
  });

  // Guard against over-correction: when every earlier phase is [x], completing
  // the numerically-highest phase IS still the milestone end.
  test('still detects milestone-end when all lower phases are checked complete', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n- [x] Phase 9: Introspection\n- [ ] Phase 10: Complement\n\n### Phase 9: Introspection\n**Goal:** baseline\n\n### Phase 10: Complement\n**Goal:** complement\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 10\n**Status:** In progress\n**Current Plan:** 10-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );
    const p10 = path.join(tmpDir, '.planning', 'phases', '10-complement');
    fs.mkdirSync(p10, { recursive: true });
    fs.writeFileSync(path.join(p10, '10-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p10, '10-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 10', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'all lower phases complete → Phase 10 is milestone-end');
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(/All phases complete/i.test(state), 'status should be "All phases complete"');
  });

  // The lower-phase scan must not treat an unrelated checklist line that merely
  // mentions "Phase N" (no `:` after the number) as an outstanding phase — the
  // checkbox regex is anchored like the sibling phase scan.
  test('does not treat an unrelated checklist line mentioning a phase number as outstanding', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n- [ ] Add regression coverage for Phase 3 rollback\n- [ ] Phase 5: Final\n\n### Phase 5: Final\n**Goal:** end\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 05\n**Status:** In progress\n**Current Plan:** 05-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );
    const p5 = path.join(tmpDir, '.planning', 'phases', '05-final');
    fs.mkdirSync(p5, { recursive: true });
    fs.writeFileSync(path.join(p5, '05-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p5, '05-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.is_last_phase,
      true,
      'the "Phase 3 rollback" prose line must NOT be read as an outstanding Phase 3',
    );
  });

  // #1912 parity: in workstream mode with no active workstream, planningDir(cwd)
  // resolves to root .planning — writing STATE.md/ROADMAP.md into the shared root
  // that other workstreams read. Refuse instead of silently writing root.
  test('refuses to write root in workstream mode when no workstream is resolved', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'beta'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n**Current Phase:** 01\n**Status:** In progress\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Phase 1: A\n\n### Phase 1: A\n**Goal:** x\n',
    );

    const result = runGsdTools('phase complete 1', tmpDir);
    assert.equal(result.success, false, 'should refuse rather than silently writing root STATE/ROADMAP');
    assert.match(result.error || '', /workstream|--ws/i, 'error should name the workstream requirement');
  });

  test('refuses to write root when GSD_WORKSTREAM is whitespace only', (t) => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: A\n**Goal:** x\n');
    const previous = process.env.GSD_WORKSTREAM;
    t.after(() => {
      if (previous === undefined) delete process.env.GSD_WORKSTREAM;
      else process.env.GSD_WORKSTREAM = previous;
    });
    process.env.GSD_WORKSTREAM = ' \t ';

    const result = runGsdTools('phase complete 1', tmpDir);
    assert.equal(result.success, false, 'a whitespace workstream must not write the shared root');
    assert.match(result.error || '', /workstream|--ws/i);
  });

  // An explicit --ws satisfies the guard (it sets GSD_WORKSTREAM upstream) AND
  // targets that workstream — the write must land in the workstream's own
  // STATE.md/ROADMAP.md, leaving root untouched.
  test('--ws satisfies the guard and writes the workstream, not root', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'beta'), { recursive: true });
    const wsDir = path.join(tmpDir, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(path.join(wsDir, 'phases', '01-only'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Only\n**Goal:** x\n');
    fs.writeFileSync(
      path.join(wsDir, 'STATE.md'),
      '# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** W\n',
    );
    fs.writeFileSync(path.join(wsDir, 'phases', '01-only', '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(wsDir, 'phases', '01-only', '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(
      path.join(wsDir, 'phases', '01-only', '01-VERIFICATION.md'),
      '---\nstatus: passed\n---\n# Verification\n',
    );

    // A distinct root STATE.md that must be left byte-for-byte untouched.
    const rootState = '# ROOT State\n\n**Current Phase:** 99\n**Status:** Root sentinel\n';
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), rootState);

    const result = runGsdTools('phase complete 1 --ws alpha', tmpDir);
    assert.ok(result.success, `--ws alpha should complete in the workstream: ${result.error}`);

    // Root STATE.md must be untouched — the write landed in the workstream.
    assert.strictEqual(
      fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8'),
      rootState,
      'root STATE.md must NOT be written when --ws targets a workstream',
    );
    // The workstream's own STATE.md advanced (single phase → all phases complete).
    const wsState = fs.readFileSync(path.join(wsDir, 'STATE.md'), 'utf-8');
    assert.match(wsState, /All phases complete/i, "the workstream's STATE.md should be the one updated");
  });

  // The guard only fires in workstream mode — a flat project (no workstreams dir)
  // completes normally.
  test('flat mode (no workstreams dir) still completes normally', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n### Phase 1: Only\n**Goal:** x\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-only');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `flat mode should still complete: ${result.error}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// exact token matching (no prefix collisions)
// ─────────────────────────────────────────────────────────────────────────────

describe('phase resolution uses exact token matching', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('1009 must NOT match 1009A-feature-consistency when 1009 dir is absent', () => {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    fs.mkdirSync(path.join(phasesDir, '1009A-feature-consistency'));
    fs.writeFileSync(path.join(phasesDir, '1009A-feature-consistency', 'PLAN.md'), '# Plan');

    const result = runGsdTools('find-phase 1009', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'should NOT find phase 1009 when only 1009A exists');
  });

  test('1009 matches 1009-pipeline-accuracy-fix when both exist', () => {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    fs.mkdirSync(path.join(phasesDir, '1009-pipeline-accuracy-fix'));
    fs.mkdirSync(path.join(phasesDir, '1009A-feature-consistency'));
    fs.writeFileSync(path.join(phasesDir, '1009-pipeline-accuracy-fix', 'PLAN.md'), '# Plan');

    const result = runGsdTools('find-phase 1009', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'should find phase 1009');
    assert.ok(
      output.directory.includes('1009-pipeline-accuracy-fix'),
      `should match 1009-pipeline-accuracy-fix, got: ${output.directory}`
    );
  });

  test('999.6 must NOT match 999.60-episode-processing when 999.6 dir is absent', () => {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    fs.mkdirSync(path.join(phasesDir, '999.60-episode-processing'));
    fs.writeFileSync(path.join(phasesDir, '999.60-episode-processing', 'PLAN.md'), '# Plan');

    const result = runGsdTools('find-phase 999.6', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'should NOT find phase 999.6 when only 999.60 exists');
  });

  test('999.6 matches 999.6-ground-truth-dataset when both exist', () => {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    fs.mkdirSync(path.join(phasesDir, '999.6-ground-truth-dataset'));
    fs.mkdirSync(path.join(phasesDir, '999.60-episode-processing'));
    fs.writeFileSync(path.join(phasesDir, '999.6-ground-truth-dataset', 'PLAN.md'), '# Plan');

    const result = runGsdTools('find-phase 999.6', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'should find phase 999.6');
    assert.ok(
      output.directory.includes('999.6-ground-truth-dataset'),
      `should match 999.6-ground-truth-dataset, got: ${output.directory}`
    );
  });

  test('normal non-colliding phases still resolve', () => {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    fs.mkdirSync(path.join(phasesDir, '01-foundation'));
    fs.mkdirSync(path.join(phasesDir, '02-implementation'));
    fs.writeFileSync(path.join(phasesDir, '01-foundation', 'PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(phasesDir, '02-implementation', 'PLAN.md'), '# Plan');

    const r1 = runGsdTools('find-phase 1', tmpDir);
    assert.ok(r1.success, `Command failed for phase 1: ${r1.error}`);
    const o1 = JSON.parse(r1.output);
    assert.strictEqual(o1.found, true, 'should find phase 1');
    assert.ok(o1.directory.includes('01-foundation'), `should match 01-foundation, got: ${o1.directory}`);

    const r2 = runGsdTools('find-phase 2', tmpDir);
    assert.ok(r2.success, `Command failed for phase 2: ${r2.error}`);
    const o2 = JSON.parse(r2.output);
    assert.strictEqual(o2.found, true, 'should find phase 2');
    assert.ok(o2.directory.includes('02-implementation'), `should match 02-implementation, got: ${o2.directory}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase complete — Performance Metrics gate (Step 2 — Gate 4)
// ─────────────────────────────────────────────────────────────────────────────

describe('phase complete updates Performance Metrics', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('after cmdPhaseComplete: Performance Metrics has updated total plans count', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# Project State\n\n**Current Phase:** 2\n**Status:** Executing Phase 2\n**Total Plans in Phase:** 3\n**Current Plan:** 3\n**Completed Phases:** 0\n**Total Phases:** 3\n**Progress:** 0%\n\n## Performance Metrics\n\n**Velocity:**\n- Total plans completed: 0\n- Average duration: N/A\n- Total execution time: 0 hours\n\n**By Phase:**\n\n| Phase | Plans | Total | Avg/Plan |\n|-------|-------|-------|----------|\n\n## Accumulated Context\n`
    );

    const phaseDir = path.join(tmpDir, '.planning', 'phases', '02-core');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '02-01-PLAN.md'), '# Plan 1\n');
    fs.writeFileSync(path.join(phaseDir, '02-02-PLAN.md'), '# Plan 2\n');
    fs.writeFileSync(path.join(phaseDir, '02-03-PLAN.md'), '# Plan 3\n');
    fs.writeFileSync(path.join(phaseDir, '02-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '02-02-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '02-03-SUMMARY.md'), '# Summary\n');

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## Phase 2: Core\n\n- [ ] Phase 2: Core Systems\n`
    );

    const result = runVerifiedPhaseComplete('phase complete 2', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);

    const stateAfter = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(stateAfter.match(/Total plans completed:\s*3/), 'Total plans completed should be 3');
  });

  test('after cmdPhaseComplete: By Phase table has row for completed phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# Project State\n\n**Current Phase:** 1\n**Status:** Executing Phase 1\n**Total Plans in Phase:** 2\n**Current Plan:** 2\n**Completed Phases:** 0\n**Total Phases:** 2\n**Progress:** 0%\n\n## Performance Metrics\n\n**Velocity:**\n- Total plans completed: 0\n- Average duration: N/A\n- Total execution time: 0 hours\n\n**By Phase:**\n\n| Phase | Plans | Total | Avg/Plan |\n|-------|-------|-------|----------|\n\n## Accumulated Context\n`
    );

    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '01-02-SUMMARY.md'), '# Summary\n');

    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## Phase 1: Setup\n\n- [ ] Phase 1: Setup\n`
    );

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);

    const stateAfter = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(stateAfter.match(/\|\s*1\s*\|\s*2\s*\|/), 'By Phase table should have row for phase 1 with 2 plans');
    // Row must appear BEFORE the next section, not after it (regression: empty table body regex)
    const rowIdx = stateAfter.indexOf('| 1 |');
    const accIdx = stateAfter.indexOf('## Accumulated Context');
    if (accIdx !== -1) {
      assert.ok(rowIdx < accIdx, 'By Phase row must appear before ## Accumulated Context section');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase complete — backlog phase (999.x) exclusion (#2129)
// ─────────────────────────────────────────────────────────────────────────────

describe('phase complete excludes 999.x backlog from next-phase (#2129)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('next phase skips 999.x backlog dirs and falls back to roadmap', () => {
    // ROADMAP defines phases 1, 2, 3 and a backlog 999.1
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '- [ ] Phase 1: Setup',
        '- [ ] Phase 2: Core',
        '- [ ] Phase 3: Polish',
        '- [ ] Phase 999.1: Backlog idea',
        '',
        '### Phase 1: Setup',
        '**Goal:** Initial setup',
        '',
        '### Phase 2: Core',
        '**Goal:** Build core',
        '',
        '### Phase 3: Polish',
        '**Goal:** Polish everything',
        '',
        '### Phase 999.1: Backlog idea',
        '**Goal:** Parked idea',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '# State',
        '',
        '**Current Phase:** 02',
        '**Status:** In progress',
        '**Current Plan:** 02-01',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working',
      ].join('\n')
    );

    // Phase 1 and 2 exist on disk, phase 3 does NOT exist yet, 999.1 DOES exist
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const p2 = path.join(tmpDir, '.planning', 'phases', '02-core');
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p2, '02-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p2, '02-01-SUMMARY.md'), '# Summary');

    // Backlog stub on disk — this is what triggers the bug
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '999.1-backlog-idea'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 2', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    // #3350: with stage 3 (#2028 lowest-outstanding) no longer gated behind
    // stages 1-2 missing, the unchecked Phase 1 row outranks the positionally-
    // next Phase 3 heading — a phase is complete iff its roadmap checkbox is
    // `[x]` (#2028), and Phase 1's row is unchecked despite its dir on disk
    // (same drift shape #2949's realLowerOutstandingPhaseStillSelected pins).
    // The #2129 contract itself is unchanged: 999.x is NEVER selected.
    assert.notEqual(output.next_phase, '999.1', '999.x backlog must never be next_phase');
    assert.strictEqual(output.next_phase, '1', 'lowest unchecked phase (1) wins over positional 3 (#3350); never 999.1');
    assert.strictEqual(output.is_last_phase, false, 'should not be last phase');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #1962 — normalizePhaseName preserves letter suffix case
// (consolidated from tests/bug-1962-phase-suffix-case.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #1962: normalizePhaseName preserves letter suffix case', () => {
  test('lowercase suffix preserved: 16c → 16c', () => {
    assert.equal(normalizePhaseName('16c'), '16c');
  });

  test('uppercase suffix preserved: 16C → 16C', () => {
    assert.equal(normalizePhaseName('16C'), '16C');
  });

  test('single digit padded with lowercase suffix: 1a → 01a', () => {
    assert.equal(normalizePhaseName('1a'), '01a');
  });

  test('single digit padded with uppercase suffix: 1A → 01A', () => {
    assert.equal(normalizePhaseName('1A'), '01A');
  });

  test('no suffix unchanged: 16 → 16', () => {
    assert.equal(normalizePhaseName('16'), '16');
  });

  test('decimal suffix preserved: 16.1 → 16.1', () => {
    assert.equal(normalizePhaseName('16.1'), '16.1');
  });

  test('letter + decimal preserved: 16c.2 → 16c.2', () => {
    assert.equal(normalizePhaseName('16c.2'), '16c.2');
  });

  test('project code prefix stripped, suffix case preserved: CK-01a → 01a', () => {
    assert.equal(normalizePhaseName('CK-01a'), '01a');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #1998 — phase complete updates overview checkbox
// (consolidated from tests/bug-1998-phase-complete-checkbox.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run `gsd-tools phase complete <phase>` for the phase-complete regression
 * suites and return its stdout.
 *
 * It runs in this process (#6334). While every call was its own child, a tight
 * timeout could SIGTERM the child before `phase complete` wrote ROADMAP.md, and
 * a call site that swallowed the kill then asserted on the pristine file (bug
 * #1998, an intermittent "checkbox not checked"). There is no child to kill
 * now, so the timeout and the kill handling are gone and the failure shows as
 * what it is. A *clean* non-zero exit is still tolerated when `tolerateExit`
 * is set, because the ROADMAP write has already landed before any post-write
 * step that may exit non-zero in these minimal fixtures.
 */
function runPhaseComplete(tmpDir, { phase = '1', tolerateExit = false } = {}) {
  writePassedVerificationForPhase(tmpDir, phase);
  // In this process (#6334): there is no child to be killed, so the timeout and
  // signal handling this helper once carried (#1998) has nothing left to guard.
  const r = runGsdToolsCaptured(['phase', 'complete', phase], tmpDir);
  if (r.exitCode === 0) {
    return r.stdout;
  }
  if (tolerateExit) {
    return `${r.stdout || ''}${r.stderr || ''}`;
  }
  const err = new Error(
    `gsd-tools phase complete ${phase} failed — exitCode=${r.exitCode} stderr=${r.stderr.trim()}`
  );
  err.status = r.exitCode;
  err.stdout = r.stdout;
  err.stderr = r.stderr;
  throw err;
}

describe('bug #1998: phase complete updates overview checkbox', () => {
  let tmpDir;
  let planningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1998-'));
    planningDir = path.join(tmpDir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });

    // Minimal config
    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ project_code: 'TEST' })
    );

    // Minimal STATE.md
    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      '---\ncurrent_phase: 1\nstatus: executing\n---\n# State\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('checkbox updated when no archived milestones exist', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 1: Foundation** - core setup',
      '- [ ] **Phase 2: Features** - add features',
      '',
      '## Progress',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Foundation | 0/1 | Pending | - |',
      '| 2. Features | 0/1 | Pending | - |',
    ].join('\n'));

    runPhaseComplete(tmpDir, { tolerateExit: true });

    const result = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(result, /- \[x\] \*\*Phase 1: Foundation\*\*/, 'overview checkbox should be checked');
    assert.match(result, /- \[ \] \*\*Phase 2: Features\*\*/, 'phase 2 checkbox should remain unchecked');
  });

  test('checkbox updated when archived milestones exist in <details>', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-setup');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap v2.0',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 1: Setup** - initial setup',
      '- [ ] **Phase 2: Build** - build features',
      '',
      '## Progress',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Setup | 0/1 | Pending | - |',
      '| 2. Build | 0/1 | Pending | - |',
      '',
      '<details>',
      '<summary>v1.0 (Archived)</summary>',
      '',
      '## v1.0 Phases',
      '- [x] **Phase 1: Init** - initialization',
      '- [x] **Phase 2: Deploy** - deployment',
      '',
      '</details>',
    ].join('\n'));

    runPhaseComplete(tmpDir, { tolerateExit: true });

    const result = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(result, /- \[x\] \*\*Phase 1: Setup\*\*/, 'current milestone checkbox should be checked');
    assert.match(result, /- \[ \] \*\*Phase 2: Build\*\*/, 'phase 2 checkbox should remain unchecked');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #2005 — phase complete inside <details> updates plan count
// (consolidated from tests/bug-2005-phase-complete-details.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #2005: phase complete updates plan count when milestone is inside <details>', () => {
  let tmpDir;
  let planningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2005-'));
    planningDir = path.join(tmpDir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });

    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ project_code: 'TEST' })
    );

    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      '---\ncurrent_phase: 1\nstatus: executing\nmilestone: v2.0\n---\n# State\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('plan count is updated when current milestone is wrapped in <details>', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-setup');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.\n'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '<details>',
      '<summary>v1.0 (shipped)</summary>',
      '',
      '## v1.0 Phases',
      '- [x] **Phase 0: Bootstrap** - shipped',
      '',
      '</details>',
      '',
      '<details open>',
      '<summary>v2.0 (in progress)</summary>',
      '',
      '## v2.0 Phases',
      '',
      '- [ ] **Phase 1: Setup** - initial setup',
      '- [ ] **Phase 2: Build** - build features',
      '',
      '## Progress',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Setup | 0/1 | Pending | - |',
      '| 2. Build | 0/1 | Pending | - |',
      '',
      '### Phase 1: Setup',
      '',
      '**Plans:** 0/1 plans complete',
      '',
      '### Phase 2: Build',
      '',
      '**Plans:** 0/1 plans complete',
      '',
      '</details>',
    ].join('\n'));

    runPhaseComplete(tmpDir, { tolerateExit: true });

    const result = fs.readFileSync(roadmapPath, 'utf-8');

    assert.match(
      result,
      /\*\*Plans:\*\*\s*1\/1 plans complete/,
      'plan count in Phase 1 section must be updated to 1/1 plans complete'
    );
    assert.match(
      result,
      /- \[x\] \*\*Phase 1: Setup\*\*/,
      'Phase 1 checkbox must be checked after completion'
    );
    assert.match(
      result,
      /- \[ \] \*\*Phase 2: Build\*\*/,
      'Phase 2 checkbox must remain unchecked'
    );
  });

  test('phase complete with all milestones in <details> does not corrupt phase 2 plan count', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-setup');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.\n'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '<details open>',
      '<summary>v2.0 (in progress)</summary>',
      '',
      '## v2.0 Phases',
      '',
      '- [ ] **Phase 1: Setup** - initial setup',
      '- [ ] **Phase 2: Build** - build features',
      '',
      '### Phase 1: Setup',
      '',
      '**Plans:** 0/1 plans complete',
      '',
      '### Phase 2: Build',
      '',
      '**Plans:** 0/2 plans complete',
      '',
      '</details>',
    ].join('\n'));

    runPhaseComplete(tmpDir, { tolerateExit: true });

    const result = fs.readFileSync(roadmapPath, 'utf-8');

    assert.match(
      result,
      /Phase 2: Build[\s\S]*?\*\*Plans:\*\*\s*0\/2 plans complete/,
      'Phase 2 plan count must remain 0/2 (untouched)'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #2526 — phase complete warns about unregistered REQ-IDs
// (consolidated from tests/bug-2526-phase-complete-req-discovery.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #2526: phase complete warns about unregistered REQ-IDs', () => {
  let tmpDir;
  let planningDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2526-'));
    planningDir = path.join(tmpDir, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });

    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ project_code: '' })
    );

    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      '---\ncurrent_phase: 1\nstatus: executing\n---\n# State\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('emits warning for REQ-IDs in body but missing from Traceability table', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Build core',
      '**Requirements:** REQ-001',
      '**Plans:** 1 plans',
      '',
      'Plans:',
      '- [x] 01-1-PLAN.md',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Foundation | 0/1 | Pending | - |',
    ].join('\n'));

    const reqPath = path.join(planningDir, 'REQUIREMENTS.md');
    fs.writeFileSync(reqPath, [
      '# Requirements',
      '',
      '## Functional Requirements',
      '',
      '- [x] **REQ-001**: Core data model',
      '- [ ] **REQ-002**: User authentication',
      '- [ ] **REQ-003**: API endpoints',
      '',
      '## Traceability',
      '',
      '| REQ-ID | Phase | Status |',
      '|--------|-------|--------|',
      '| REQ-001 | 1 | Pending |',
    ].join('\n'));

    const combined = runPhaseComplete(tmpDir);
    assert.match(combined, /REQ-002/, 'output should mention REQ-002 as missing from Traceability table');
    assert.match(combined, /REQ-003/, 'output should mention REQ-003 as missing from Traceability table');
  });

  test('no warning when all body REQ-IDs are present in Traceability table', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Build core',
      '**Requirements:** REQ-001, REQ-002',
      '**Plans:** 1 plans',
      '',
      'Plans:',
      '- [x] 01-1-PLAN.md',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Foundation | 0/1 | Pending | - |',
    ].join('\n'));

    const reqPath = path.join(planningDir, 'REQUIREMENTS.md');
    fs.writeFileSync(reqPath, [
      '# Requirements',
      '',
      '## Functional Requirements',
      '',
      '- [x] **REQ-001**: Core data model',
      '- [x] **REQ-002**: User authentication',
      '',
      '## Traceability',
      '',
      '| REQ-ID | Phase | Status |',
      '|--------|-------|--------|',
      '| REQ-001 | 1 | Pending |',
      '| REQ-002 | 1 | Pending |',
    ].join('\n'));

    const combined = runPhaseComplete(tmpDir);
    assert.doesNotMatch(
      combined,
      /unregistered|missing.*traceability|not in.*traceability/i,
      'no warning should appear when all REQ-IDs are in the table'
    );
  });

  test('warning includes all missing REQ-IDs, not just the first', () => {
    const phasesDir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.writeFileSync(
      path.join(phasesDir, '01-1-PLAN.md'),
      '---\nphase: 1\nplan: 1\n---\n# Plan 1\n'
    );
    fs.writeFileSync(
      path.join(phasesDir, '01-1-SUMMARY.md'),
      '---\nstatus: complete\n---\n# Summary\nDone.'
    );

    const roadmapPath = path.join(planningDir, 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Build core',
      '**Requirements:** REQ-001',
      '**Plans:** 1 plans',
      '',
      'Plans:',
      '- [x] 01-1-PLAN.md',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 1. Foundation | 0/1 | Pending | - |',
    ].join('\n'));

    const reqPath = path.join(planningDir, 'REQUIREMENTS.md');
    fs.writeFileSync(reqPath, [
      '# Requirements',
      '',
      '- [x] **REQ-001**: Core data model',
      '- [ ] **REQ-002**: User auth',
      '- [ ] **REQ-003**: API',
      '- [ ] **REQ-004**: Reports',
      '',
      '## Traceability',
      '',
      '| REQ-ID | Phase | Status |',
      '|--------|-------|--------|',
      '| REQ-001 | 1 | Pending |',
    ].join('\n'));

    const combined = runPhaseComplete(tmpDir);
    assert.match(combined, /REQ-002/, 'should warn about REQ-002');
    assert.match(combined, /REQ-003/, 'should warn about REQ-003');
    assert.match(combined, /REQ-004/, 'should warn about REQ-004');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #3287 — phase-dir prefix parity across creation paths
// (consolidated from tests/bug-3287-phase-dir-prefix-parity.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

// ─── shared fixture for bug-3287 ─────────────────────────────────────────────
function makeXRProject(tmpDir) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'config.json'),
    JSON.stringify({ project_code: 'XR' }),
  );
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'),
    [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '**Goal:** Setup project',
      '**Plans:** 0 plans',
      '',
      '---',
      '',
    ].join('\n'),
  );
}

describe('bug-3287 — phase.add emits project_code prefix (sanity)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('phase.add creates XR-02-<slug> when project_code is XR', () => {
    makeXRProject(tmpDir);

    const result = runGsdTools('phase add auth service', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `phase.add failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_number, 2, 'phase number should be 2');

    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    const dirs = fs.readdirSync(phasesDir);
    const prefixedDirs = dirs.filter(d => d.startsWith('XR-'));
    assert.ok(
      prefixedDirs.length > 0,
      `Expected at least one XR- prefixed dir, got: ${JSON.stringify(dirs)}`,
    );
    assert.ok(
      dirs.some(d => d === 'XR-02-auth-service'),
      `Expected XR-02-auth-service, got: ${JSON.stringify(dirs)}`,
    );
  });
});

describe('bug-3287 — init phase-op exposes expected_phase_dir with project_code prefix', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('returns expected_phase_dir with XR- prefix when phase directory does not exist', () => {
    makeXRProject(tmpDir);

    const result = runGsdTools('init phase-op 1', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `init phase-op failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_found, true, 'phase should be found in roadmap');
    assert.strictEqual(output.phase_dir, null, 'phase_dir should be null (no dir yet)');

    assert.ok(
      typeof output.expected_phase_dir === 'string',
      `expected_phase_dir should be a string, got: ${JSON.stringify(output.expected_phase_dir)}`,
    );
    assert.ok(
      output.expected_phase_dir.includes('XR-'),
      `expected_phase_dir should contain XR- prefix, got: "${output.expected_phase_dir}"`,
    );
    assert.ok(
      output.expected_phase_dir.includes('foundation'),
      `expected_phase_dir should contain the phase slug, got: "${output.expected_phase_dir}"`,
    );
  });

  test('expected_phase_dir is null when no project_code is set', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({}),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n',
    );

    const result = runGsdTools('init phase-op 1', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `init phase-op failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_dir, null);
    assert.ok(
      typeof output.expected_phase_dir === 'string',
      `expected_phase_dir should be a string even without project_code, got: ${JSON.stringify(output.expected_phase_dir)}`,
    );
    assert.ok(
      !output.expected_phase_dir.match(/^[A-Z][A-Z0-9]*-/),
      `expected_phase_dir should have NO prefix without project_code, got: "${output.expected_phase_dir}"`,
    );
  });
});

describe('bug-3287 — init plan-phase exposes expected_phase_dir with project_code prefix', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('returns expected_phase_dir with XR- prefix when phase directory does not exist', () => {
    makeXRProject(tmpDir);

    const result = runGsdTools('init plan-phase 1', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `init plan-phase failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_found, true, 'phase should be found in roadmap');
    assert.strictEqual(output.phase_dir, null, 'phase_dir should be null (no dir yet)');

    assert.ok(
      typeof output.expected_phase_dir === 'string',
      `expected_phase_dir should be a string, got: ${JSON.stringify(output.expected_phase_dir)}`,
    );
    assert.ok(
      output.expected_phase_dir.includes('XR-'),
      `expected_phase_dir should contain XR- prefix, got: "${output.expected_phase_dir}"`,
    );
    assert.ok(
      output.expected_phase_dir.includes('foundation'),
      `expected_phase_dir should contain the phase slug, got: "${output.expected_phase_dir}"`,
    );
  });

  test('expected_phase_dir omits prefix when project_code is not set', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({}),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n---\n',
    );

    const result = runGsdTools('init plan-phase 1', tmpDir, isolatedEnv({ home: tmpDir }));
    assert.ok(result.success, `init plan-phase failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_dir, null);
    assert.ok(
      typeof output.expected_phase_dir === 'string',
      `expected_phase_dir should be a string, got: ${JSON.stringify(output.expected_phase_dir)}`,
    );
    assert.ok(
      !output.expected_phase_dir.match(/^[A-Z][A-Z0-9]*-/),
      `expected_phase_dir should have NO prefix without project_code, got: "${output.expected_phase_dir}"`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #3298 — phase-dir prefix drift in workflows
// (consolidated from tests/bug-3298-phase-dir-prefix-drift-in-workflows.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

{
  const IMPORT_WF = path.join(__dirname, '..', 'gsd-core', 'workflows', 'import.md');
  const BACKLOG_WF = path.join(__dirname, '..', 'gsd-core', 'workflows', 'add-backlog.md');

  function readWorkflow(filePath) {
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read workflow file ${filePath}: ${err.message}`);
    }
  }

  function containsBareTemplateMkdir(content) {
    return /mkdir[^`\r\n]*\.planning\/phases\/\{[A-Z0-9]+\}-\{/.test(content);
  }

  function containsBareShellVarMkdir(content) {
    return /mkdir[^`\r\n]*\.planning\/phases\/"\$\{(?:NEXT|NN|PHASE)[^}]*\}-/.test(content)
      || /mkdir[^`\r\n]*\.planning\/phases\/\$\{(?:NEXT|NN|PHASE)[^}]*\}-/.test(content);
  }

  // The plan-milestone-gaps arm was removed along with that workflow file in
  // #3560 (its command was deleted by #2790). The import.md and
  // add-backlog.md arms below still guard the same phase-dir prefix drift.

  describe('bug-3298 — import.md must not construct bare {NN}-{slug} phase dirs', () => {
    test('workflow file exists', () => {
      assert.ok(fs.existsSync(IMPORT_WF), `import.md must exist at ${IMPORT_WF}`);
    });

    test('plan_convert step must not use bare {NN}-{slug} mkdir pattern', () => {
      const content = readWorkflow(IMPORT_WF);
      assert.ok(
        !containsBareTemplateMkdir(content),
        'import.md must not contain bare mkdir .planning/phases/{NN}-{slug} pattern — use expected_phase_dir from init.phase-op',
      );
    });

    test('plan_convert step must use expected_phase_dir for directory creation', () => {
      const content = readWorkflow(IMPORT_WF);
      assert.ok(
        content.includes('expected_phase_dir'),
        'import.md must use expected_phase_dir (from init.phase-op) to create phase directory with project_code prefix',
      );
    });

    test('plan_convert step must call init.phase-op to resolve the prefixed dir', () => {
      const content = readWorkflow(IMPORT_WF);
      assert.ok(
        content.includes('init.phase-op') || content.includes('init phase-op'),
        'import.md must call gsd-sdk query init.phase-op to get expected_phase_dir with project_code prefix',
      );
    });
  });

  describe('bug-3298 — add-backlog.md must apply project_code prefix when creating 999.x dirs', () => {
    test('workflow file exists', () => {
      assert.ok(fs.existsSync(BACKLOG_WF), `add-backlog.md must exist at ${BACKLOG_WF}`);
    });

    test('step 4 must not use bare ${NEXT}-${SLUG} mkdir without project_code prefix', () => {
      const content = readWorkflow(BACKLOG_WF);
      assert.ok(
        !containsBareShellVarMkdir(content),
        'add-backlog.md must not create .planning/phases/${NEXT}-${SLUG} without a project_code prefix variable — apply ${PREFIX} (or equivalent) before ${NEXT}',
      );
    });

    test('step 4 must reference project_code or a prefix variable before the phase number', () => {
      const content = readWorkflow(BACKLOG_WF);
      const hasProjectCodeRef = content.includes('project_code') || content.includes('PROJECT_CODE');
      const hasPrefixVar = content.includes('${PREFIX}') || content.includes('${PHASE_PREFIX}') || content.includes('${CODE}');
      assert.ok(
        hasProjectCodeRef || hasPrefixVar,
        'add-backlog.md must read project_code (or use a PREFIX variable) to apply the project_code prefix to the 999.x phase directory name',
      );
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #3517 — phase.complete leaves STATE.md with stale fields
// (consolidated from tests/bug-3517-phase-complete-state-md-staleness.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

{
  // Typed STATE.md surfaces (#3090) — replaces raw regex/substring matching
  // on STATE.md content written by phase.complete in this bug-#3517 block.
  const { stateExtractField } = require('../gsd-core/bin/lib/state-document.cjs');
  const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
  const { parseMarkdownTable } = require('../gsd-core/bin/lib/markdown-table.cjs');
  const { parsePhaseFromProse } = require('../gsd-core/bin/lib/phase-id.cjs');

  function runSdkQuery(args, cwd) {
    if (Array.isArray(args) && args[0] === 'phase.complete') {
      writePassedVerificationForPhase(cwd, args[1]);
    }
    const result = runGsdTools(args, cwd);
    if (!result.success) return { success: false, error: result.error };
    try {
      const parsed = JSON.parse(result.output || '{}');
      return { success: true, data: parsed };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  function setupPhase3517Project(tmpDir) {
    const planningDir = path.join(tmpDir, '.planning');
    const phasesDir = path.join(planningDir, 'phases');
    fs.mkdirSync(planningDir, { recursive: true });
    fs.mkdirSync(phasesDir, { recursive: true });

    fs.writeFileSync(
      path.join(planningDir, 'config.json'),
      JSON.stringify({ project_code: 'TEST' }),
    );

    const roadmap = [
      '# Roadmap',
      '',
      '## Current Milestone: v3.0',
      '',
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 4.    | 3/3   | Complete | 2026-04-01 |',
      '| 5.    | 7/7   | In Progress |  |',
      '| 6.    | 0/5   | Not Started |  |',
      '',
      '- [x] Phase 4: Foundation (completed 2026-04-01)',
      '- [ ] Phase 5: Core API',
      '- [ ] Phase 6: Integration',
      '',
      '### Phase 4: Foundation',
      '',
      '**Goal:** Foundation work',
      '**Plans:** 3/3 plans complete',
      '',
      '### Phase 5: Core API',
      '',
      '**Goal:** Build core API layer',
      '**Plans:** 7 plans',
      '',
      'Plans:',
      '- [ ] 05-01 plan',
      '- [ ] 05-02 plan',
      '- [ ] 05-03 plan',
      '- [ ] 05-04 plan',
      '- [ ] 05-05 plan',
      '- [ ] 05-06 plan',
      '- [ ] 05-07 plan',
      '',
      '### Phase 6: Integration',
      '',
      '**Goal:** Integration work',
      '**Plans:** 5 plans',
      '',
      '---',
      '*Last updated: 2026-05-14*',
    ].join('\n');

    fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmap);

    const state = [
      '---',
      'gsd_state_version: 1.0',
      'milestone: v3.0',
      'milestone_name: Core Platform',
      'status: executing',
      'stopped_at: Completed 05-03-PLAN.md',
      'last_updated: 2026-05-10T08:00:00.000Z',
      'progress:',
      '  total_phases: 3',
      '  completed_phases: 1',
      '  total_plans: 15',
      '  completed_plans: 6',
      '  percent: 33',
      '---',
      '',
      '# Project State',
      '',
      '## Current Position',
      '',
      '**Current focus:** Phase 5 — Core API',
      'Phase: 5 of 3 (Core API) — EXECUTING',
      'Plan: 7 of 7',
      'Status: Executing Phase 5',
      'Last activity: 2026-05-10',
      '',
      '## Progress',
      '',
      'Progress: [████████████░░░░] 40% (1/3 phases complete before Phase 5 closeout)',
      '',
      '## Performance Metrics',
      '',
      '**Velocity:**',
      '',
      '- Total plans completed: 6',
      '- Average duration: 2h',
      '- Total execution time: 14 hours',
      '- Window: 2026-04-01 to 2026-05-10',
      '',
      '**By Phase:**',
      '',
      '| Phase | Plans | Total | Avg/Plan |',
      '|-------|-------|-------|----------|',
      '| 4 | 3 | - | - |',
      '',
      '## Session Continuity',
      '',
      'Last session: 2026-05-10T08:00:00.000Z',
      'Stopped at: Completed 05-07-PLAN.md',
    ].join('\n');

    fs.writeFileSync(path.join(planningDir, 'STATE.md'), state);

    const phase5Dir = path.join(phasesDir, '05-core-api');
    fs.mkdirSync(phase5Dir, { recursive: true });
    for (let i = 1; i <= 7; i++) {
      const padded = String(i).padStart(2, '0');
      fs.writeFileSync(path.join(phase5Dir, `05-${padded}-PLAN.md`), `plan ${i}`, 'utf8');
      fs.writeFileSync(path.join(phase5Dir, `05-${padded}-SUMMARY.md`), `summary ${i}`, 'utf8');
    }

    const phase4Dir = path.join(phasesDir, '04-foundation');
    fs.mkdirSync(phase4Dir, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      const padded = String(i).padStart(2, '0');
      fs.writeFileSync(path.join(phase4Dir, `04-${padded}-PLAN.md`), `plan ${i}`, 'utf8');
      fs.writeFileSync(path.join(phase4Dir, `04-${padded}-SUMMARY.md`), `summary ${i}`, 'utf8');
    }
    // Disk-strict completion (ADR-3180 §7.4, #3186): Phase 4 is already
    // shipped per the ROADMAP checklist/table above — a passing
    // *-VERIFICATION.md is what actually makes it count as complete now
    // (runSdkQuery's writePassedVerificationForPhase only covers the phase
    // under test, phase 5, not this already-complete phase 4 fixture).
    fs.writeFileSync(
      path.join(phase4Dir, '04-VERIFICATION.md'),
      ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
    );

    const phase6Dir = path.join(phasesDir, '06-integration');
    fs.mkdirSync(phase6Dir, { recursive: true });

    return { planningDir, phase5Dir };
  }

  function setupPhase1316Project(tmpDir) {
    const planningDir = path.join(tmpDir, '.planning');
    const phasesDir = path.join(planningDir, 'phases');
    fs.mkdirSync(planningDir, { recursive: true });
    fs.mkdirSync(phasesDir, { recursive: true });

    fs.writeFileSync(
      path.join(planningDir, 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Current Milestone: v3.0',
        '',
        '- [ ] Phase 32: Backlog-Closeout Lib Extraction',
        '- [ ] Phase 33: Follow Up Implementation',
        '',
        '### Phase 32: Backlog-Closeout Lib Extraction',
        '**Goal:** Complete closeout extraction',
        '**Plans:** 1 plans',
        '',
        '### Phase 33: Follow Up Implementation',
        '**Goal:** Continue implementation',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'status: executing',
        'current_phase: "32"',
        'last_activity: "2026-06-14"',
        'progress:',
        '  total_phases: 2',
        '  completed_phases: 0',
        '  total_plans: 1',
        '  completed_plans: 0',
        '  percent: 0',
        '---',
        '',
        '# Project State',
        '',
        '## Current Position',
        '',
        'Phase: 32 — Backlog-Closeout Lib Extraction',
        'Plan: 1 of 1',
        'Status: Executing Phase 32',
        'Last activity: 2026-06-14 — recorded planning complete',
        '',
        '## Session',
        '',
        'Last session: 2026-06-14T00:00:00.000Z',
      ].join('\n'),
    );

    const phase32Dir = path.join(phasesDir, '32-backlog-closeout-lib-extraction');
    fs.mkdirSync(phase32Dir, { recursive: true });
    fs.writeFileSync(path.join(phase32Dir, '32-01-PLAN.md'), '# Plan', 'utf8');
    fs.writeFileSync(path.join(phase32Dir, '32-01-SUMMARY.md'), '# Summary', 'utf8');
    fs.mkdirSync(path.join(phasesDir, '33-follow-up-implementation'), { recursive: true });

    return { planningDir };
  }

  describe('bug #3517: phase.complete leaves STATE.md with stale fields', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3517-'));
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    test('completed_phases is derived from ROADMAP, not blindly incremented (idempotency)', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r1 = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r1.success, `first call failed: ${r1.error}`);

      const stateAfter1 = fs.readFileSync(statePath, 'utf8');
      const progress1 = extractFrontmatter(stateAfter1).progress;
      assert.ok(progress1, 'progress not found in frontmatter after first call');
      assert.equal(
        Number(progress1.completed_phases),
        2,
        `After first call: completed_phases should be 2 (derived from ROADMAP: phases 4 and 5 complete), got ${progress1.completed_phases}`,
      );

      const r2 = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r2.success, `second call failed: ${r2.error}`);

      const stateAfter2 = fs.readFileSync(statePath, 'utf8');
      const progress2 = extractFrontmatter(stateAfter2).progress;
      assert.ok(progress2, 'progress not found in frontmatter after second call');
      assert.equal(
        Number(progress2.completed_phases),
        2,
        `After second call (same phase): completed_phases must remain 2 (idempotent), got ${progress2.completed_phases}`,
      );
    });

    test('frontmatter stopped_at is updated after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const stoppedAt = extractFrontmatter(state).stopped_at;
      assert.ok(stoppedAt, 'stopped_at not found in frontmatter');
      assert.ok(
        !stoppedAt.includes('05-03-PLAN.md'),
        `stopped_at should not still say "Completed 05-03-PLAN.md" — got: ${stoppedAt}`,
      );
      assert.ok(
        stoppedAt.toLowerCase().includes('phase 5') ||
        stoppedAt.toLowerCase().includes('complete'),
        `stopped_at should reference phase 5 completion, got: ${stoppedAt}`,
      );
    });

    test('frontmatter last_updated is refreshed to today after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const raw = extractFrontmatter(state).last_updated;
      assert.ok(raw, 'last_updated not found in frontmatter');

      // Must have been refreshed — not the stale seed value from setupPhase3517Project
      assert.notEqual(
        raw,
        '2026-05-10T08:00:00.000Z',
        `last_updated must be refreshed, but it is still the stale seed value: ${raw}`,
      );

      // Must parse as a valid ISO timestamp
      const updatedAt = new Date(raw);
      assert.ok(
        !isNaN(updatedAt.getTime()),
        `last_updated must be a valid ISO timestamp, got: ${raw}`,
      );

      // Date portion must equal today's UTC date — avoids any wall-clock window comparison
      const todayUtc = new Date().toISOString().slice(0, 10);
      const updatedDateUtc = updatedAt.toISOString().slice(0, 10);
      assert.equal(
        updatedDateUtc,
        todayUtc,
        `last_updated date portion must equal today's UTC date (${todayUtc}), got: ${updatedDateUtc}`,
      );
    });

    test('frontmatter total_plans is updated from ROADMAP plan counts after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const progress = extractFrontmatter(state).progress;
      assert.ok(progress && progress.total_plans !== undefined, 'total_plans not found in frontmatter');
      const totalPlans = Number(progress.total_plans);
      assert.ok(Number.isFinite(totalPlans) && totalPlans > 0, `total_plans must be a positive number, got: ${progress.total_plans}`);
    });

    test('frontmatter completed_plans is updated from SUMMARY file count after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const progress = extractFrontmatter(state).progress;
      assert.ok(progress && progress.completed_plans !== undefined, 'completed_plans not found in frontmatter');
      const completedPlans = Number(progress.completed_plans);
      assert.equal(
        completedPlans,
        10,
        `completed_plans should be 10 (3 phase-4 summaries + 7 phase-5 summaries), got: ${completedPlans}`,
      );
    });

    test('frontmatter percent is recomputed from fresh derived counts', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const progress = extractFrontmatter(state).progress;
      assert.ok(progress && progress.percent !== undefined, 'percent not found in frontmatter');
      assert.equal(Number(progress.percent), 67, `percent should be 67 (2/3 phases), got: ${progress.percent}`);
    });

    test('state frontmatter and numeric phase line reflect next phase after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const progress = extractFrontmatter(state).progress;
      assert.equal(
        Number(progress && progress.completed_phases),
        2,
        `completed_phases must be updated in frontmatter, got: ${progress && progress.completed_phases}`,
      );
      const phaseLine = stateExtractField(state, 'Phase');
      const { phase: nextPhase } = parsePhaseFromProse(phaseLine);
      assert.equal(
        Number(nextPhase),
        6,
        `numeric Phase line should advance to phase 6, got Phase line: ${phaseLine}`,
      );
    });

    test('prose-block STATE keeps next phase name without field-miss warnings (#1316)', () => {
      const { planningDir } = setupPhase1316Project(tmpDir);
      writePassedVerificationForPhase(tmpDir, '32');

      const result = runGsdToolsCaptured(['phase', 'complete', '32'], tmpDir);

      assert.strictEqual(result.exitCode, 0, `phase complete failed: ${result.stderr || result.stdout}`);
      assert.ok(
        !result.stderr.includes('Current Phase Name'),
        `phase.complete must not warn about missing Current Phase Name on prose-block STATE.md; stderr:\n${result.stderr}`,
      );
      assert.ok(
        !result.stderr.includes('Last Activity Description'),
        `phase.complete must not warn about missing Last Activity Description on prose-block STATE.md; stderr:\n${result.stderr}`,
      );

      const state = fs.readFileSync(path.join(planningDir, 'STATE.md'), 'utf8');
      const currentPhase = extractFrontmatter(state).current_phase;
      assert.equal(
        String(currentPhase),
        '33',
        `current_phase frontmatter must advance to 33, got: ${currentPhase}`,
      );

      const phaseLine = stateExtractField(state, 'Phase');
      const { phase: nextPhase, name: nextPhaseName } = parsePhaseFromProse(phaseLine);
      assert.equal(Number(nextPhase), 33, `Current Position Phase line must advance to 33; got Phase line: ${phaseLine}`);
      assert.equal(
        nextPhaseName,
        'Follow Up Implementation',
        `Current Position Phase line must keep the next phase name; got Phase line: ${phaseLine}`,
      );

      const lastActivity = stateExtractField(state, 'Last activity');
      assert.match(
        lastActivity || '',
        /^\d{4}-\d{2}-\d{2}\s+—\s+Phase 32 complete/,
        `Last activity line must use the template em-dash delimiter with narrative; got: ${lastActivity}`,
      );
    });

    test('body By Phase table row for completed phase shows correct plan count', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const table = parseMarkdownTable(state);
      assert.ok(table.ok, `By Phase table must parse; reason: ${table.ok ? '' : table.reason}`);
      const row = table.value.rows.find((r) => r.Phase.trim() === '5');
      assert.ok(row, `By Phase table should have a row for phase 5.\nState:\n${state}`);
      assert.equal(
        row.Plans.trim(),
        '7',
        `By Phase table row for phase 5 should show 7 summaries, got row: ${JSON.stringify(row)}`,
      );
    });

    test('full consistency check: all STATE.md fields are coherent after phase.complete', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      const stateBefore = fs.readFileSync(statePath, 'utf8');

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);
      assert.equal(r.data?.state_updated, true, 'state_updated must be true');

      const state = fs.readFileSync(statePath, 'utf8');
      // #3685: earn the `true` above — assert STATE.md's content actually
      // changed, not merely that it exists (which is all the pre-fix
      // existsSync-based flag proved).
      assert.notEqual(state, stateBefore, '#3685: STATE.md content must actually change when state_updated is true');

      const fm = extractFrontmatter(state);
      assert.equal(
        Number(fm.progress && fm.progress.completed_phases),
        2,
        `completed_phases must be 2 (4 and 5 complete), got: ${fm.progress && fm.progress.completed_phases}`,
      );
      assert.equal(
        Number(fm.progress && fm.progress.percent),
        67,
        `percent must be 67%, got: ${fm.progress && fm.progress.percent}`,
      );
      const phaseLine = stateExtractField(state, 'Phase');
      const { phase: bodyPhase } = parsePhaseFromProse(phaseLine);
      const hasPhase6 = Number(bodyPhase) === 6 || Number(fm.current_phase) === 6;
      assert.ok(
        hasPhase6,
        `STATE.md must reference Phase 6 as current after completing Phase 5. body Phase line: ${phaseLine}, frontmatter current_phase: ${fm.current_phase}`,
      );
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // #4129 row 1: `phase complete N` failed to increment completed_phases when
  // a SIBLING completed phase's verification routes `stale` (its SUMMARY was
  // touched after the verification — the issue's real-world drift). The
  // transaction flips this phase's ROADMAP row and derives the BODY counters
  // from the post-completion ROADMAP, but the frontmatter disk scan reads the
  // PRE-completion ROADMAP and the stale-dated sibling, so the persisted
  // counter stays pinned at the under-count. See .gsd/bug/
  // fix-4129-completed-phases-recompute/{10-diagnosis,50-test-matrix}.md.
  // ─────────────────────────────────────────────────────────────────────────
  describe('#4129: phase complete increments completed_phases to the ROADMAP truth', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4129-phase-'));
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    // Body Progress percent through the repo's own field extractor (never raw
    // substring matching on rendered STATE.md — CONTRIBUTING.md prohibits it).
    function bodyProgressPercentFromState(stateContent) {
      const raw = stateExtractField(stateContent, 'Progress');
      if (raw === null) return null;
      const match = raw.match(/(\d{1,3})%/);
      return match ? Number(match[1]) : null;
    }

    function setupStaleSiblingProject(tmpDir) {
      const planningDir = path.join(tmpDir, '.planning');
      const phasesDir = path.join(planningDir, 'phases');
      fs.mkdirSync(phasesDir, { recursive: true });
      fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ project_code: 'REPRO' }));

      const roadmapLines = [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 1.    | 2/2            | Complete | 2026-01-01 |',
        '| 2.    | 2/2            | Complete | 2026-01-02 |',
        '| 3.    | 2/2            | In Progress |  |',
      ];
      for (let i = 4; i <= 18; i += 1) roadmapLines.push(`| ${i}.    | 0/2            | Not Started |  |`);
      roadmapLines.push('', '- [x] Phase 1: Alpha (completed 2026-01-01)', '- [x] Phase 2: Beta (completed 2026-01-02)', '- [ ] Phase 3: Gamma');
      for (let i = 4; i <= 18; i += 1) roadmapLines.push(`- [ ] Phase ${i}: P${i}`);
      for (let i = 1; i <= 18; i += 1) {
        roadmapLines.push('', `### Phase ${i}: P${i}`, '', '**Goal:** goal', '**Plans:** 2 plans', '');
      }
      fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmapLines.join('\n'));

      fs.writeFileSync(
        path.join(planningDir, 'STATE.md'),
        [
          '---',
          'gsd_state_version: 1.0',
          'milestone: v1.0',
          'milestone_name: Programme',
          'status: executing',
          'current_phase: 3',
          'last_updated: 2026-01-02T10:00:00.000Z',
          'progress:',
          '  total_phases: 18',
          '  completed_phases: 2',
          '  total_plans: 4',
          '  completed_plans: 4',
          '  percent: 11',
          '---',
          '',
          '# Project State',
          '',
          '## Current Position',
          '',
          'Phase: 3 of 18 (Gamma) — EXECUTING',
          'Plan: 2 of 2',
          'Status: Executing Phase 3',
          'Last activity: 2026-01-02',
          '',
          '## Progress',
          '',
          'Progress: [█░░░░░░░░░] 11% (2/18 phases complete)',
          '',
          '## Session Continuity',
          '',
          'Last session: 2026-01-02T10:00:00.000Z',
          '',
        ].join('\n'),
      );

      for (const p of [1, 2, 3]) {
        const pp = String(p).padStart(2, '0');
        const dir = path.join(phasesDir, `${pp}-p${p}`);
        fs.mkdirSync(dir, { recursive: true });
        for (const i of [1, 2]) {
          fs.writeFileSync(path.join(dir, `${pp}-0${i}-PLAN.md`), '# Plan\n');
          fs.writeFileSync(path.join(dir, `${pp}-0${i}-SUMMARY.md`), '# Summary\n');
        }
        fs.writeFileSync(
          path.join(dir, `${pp}-VERIFICATION.md`),
          ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
        );
      }

      // The drift: phase 1's summary touched after its verification. No git
      // repo → the #2348 clock compares mtimes; the newer summary mtime
      // routes phase 1's verification `stale` (verified via
      // `verification status` in the diagnosis repro).
      const older = new Date('2026-01-01T00:00:00Z');
      const newer = new Date('2026-03-01T00:00:00Z');
      fs.utimesSync(path.join(phasesDir, '01-p1', '01-VERIFICATION.md'), older, older);
      fs.utimesSync(path.join(phasesDir, '01-p1', '01-01-SUMMARY.md'), newer, newer);

      return { planningDir };
    }

    test('phaseCompleteIncrementsCompletedPhasesPastStaleSibling', () => {
      setupStaleSiblingProject(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r = runSdkQuery(['phase.complete', '3'], tmpDir);
      assert.ok(r.success, `phase complete 3 failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const fm = extractFrontmatter(state);
      assert.ok(fm.progress, 'progress block must exist after phase complete');
      assert.equal(
        Number(fm.progress.completed_phases),
        3,
        `#4129: completing phase 3 must increment completed_phases to the ROADMAP truth 3 (phases 1-3 Complete), got ${fm.progress.completed_phases}`,
      );
      assert.equal(
        Number(fm.progress.percent),
        17,
        `#4129: percent must follow the incremented counter (3/18), got ${fm.progress.percent}`,
      );
      // The body bar must stay coherent with the persisted percent (#4129 AC7).
      assert.equal(bodyProgressPercentFromState(state), 17, 'the body Progress bar must carry the same 17% as the frontmatter percent');
      // The ROADMAP row this very transaction flipped is the authority.
      const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8');
      assert.ok(/^- \[x\] Phase 3: Gamma/m.test(roadmap), 'precondition: the transaction flipped the phase 3 ROADMAP checkbox');
      assert.ok(/^\| 3\.\s*\|\s*2\/2\s*\|\s*Complete\s*\|/m.test(roadmap), 'precondition: the transaction flipped the phase 3 table row');
    });

    test('phaseCompleteIsIdempotentOnTheRoadmapTruth', () => {
      setupStaleSiblingProject(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const r1 = runSdkQuery(['phase.complete', '3'], tmpDir);
      assert.ok(r1.success, `first call failed: ${r1.error}`);
      const r2 = runSdkQuery(['phase.complete', '3'], tmpDir);
      assert.ok(r2.success, `second call failed: ${r2.error}`);

      const fm = extractFrontmatter(fs.readFileSync(statePath, 'utf8'));
      assert.equal(Number(fm.progress.completed_phases), 3, '#4129: double-complete stays at the ROADMAP truth 3 (idempotent)');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // ADR-3408 §8.3 Matrix A (#3469): cmdPhaseComplete now calls the ONE
  // write-seam composition (syncAndPreserveStateMd) directly instead of
  // hand-assembling syncStateFrontmatter + applyPostSyncPreservation itself
  // (Finding 3's re-derivation). Rows A2/A3's general identity claim (the
  // composition agrees with itself regardless of caller) is covered by the
  // required fast-check property test in tests/state.test.cjs; this block
  // covers the ones that need a REAL cmdPhaseComplete run — A6/A7's atomic
  // 3-file commit, plus a concrete consumer-level demonstration that BOTH
  // sync (a body-derived field advances) and preservation (an untouched
  // curated field survives) fire together through the real CLI path.
  // ─────────────────────────────────────────────────────────────────────────

  describe('ADR-3408 §8.3 Matrix A: cmdPhaseComplete write-seam composition (#3469)', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3469-a-'));
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    // A2/A3 (concrete, consumer-level): the same real cmdPhaseComplete call
    // both advances a body-derived field (progress.completed_phases, via the
    // transition) AND restores a CLASSIFIED preserve-when-unchanged field
    // (`paused_at`) completePhaseCore's transform never touches — proof the
    // seam applies sync AND `applyPostSyncPreservation`'s policy TOGETHER
    // through the real adapter, not just the transition alone.
    test('A2/A3: phase.complete advances the body-derived phase AND restores an untouched preserve-when-unchanged field, in one write', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      // Seed a curated `paused_at` — completePhaseCore never writes the
      // `## Session` `Paused At` body line, so its pre/post body source is
      // unchanged (both absent) and the classified preserve-when-unchanged
      // row must restore this curated value over the sync's empty derive.
      const before = fs.readFileSync(statePath, 'utf8');
      fs.writeFileSync(statePath, before.replace(/^gsd_state_version: 1\.0$/m, 'gsd_state_version: 1.0\npaused_at: "curated pause note — must survive"'));

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const state = fs.readFileSync(statePath, 'utf8');
      const fm = extractFrontmatter(state);

      // A2/A3: the transition genuinely advanced the body-derived phase...
      assert.equal(Number(fm.progress && fm.progress.completed_phases), 2);

      // ...while `applyPostSyncPreservation`'s classified restore fired in
      // the SAME write — the composition's preservation stage ran, not just
      // its sync stage.
      assert.equal(
        fm.paused_at,
        'curated pause note — must survive',
        'a classified preserve-when-unchanged field completePhaseCore never touches must survive the same write',
      );
    });

    // A6 (independence): the composition returns content; the adapter's own
    // atomic 3-file envelope is unaffected — ROADMAP, REQUIREMENTS, and
    // STATE.md all change together as one unit.
    test('A6: STATE.md, ROADMAP.md, and REQUIREMENTS.md commit atomically as one unit', () => {
      setupPhase3517Project(tmpDir);
      const paths = {
        state: path.join(tmpDir, '.planning', 'STATE.md'),
        roadmap: path.join(tmpDir, '.planning', 'ROADMAP.md'),
      };
      const before = {
        state: fs.readFileSync(paths.state, 'utf8'),
        roadmap: fs.readFileSync(paths.roadmap, 'utf8'),
      };

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      const after = {
        state: fs.readFileSync(paths.state, 'utf8'),
        roadmap: fs.readFileSync(paths.roadmap, 'utf8'),
      };
      assert.notStrictEqual(after.state, before.state, 'STATE.md must change');
      assert.notStrictEqual(after.roadmap, before.roadmap, 'ROADMAP.md must change');
    });

    // A7 (IO failure, filesystem-failure category): a mid-commit failure on
    // the FIRST file in the atomic set (ROADMAP.md) leaves NONE of the three
    // partially written — including STATE.md, which now flows through the
    // shared syncAndPreserveStateMd composition before writePlanningFileSet
    // ever sees it. `t.mock.method` auto-restores at test end — never a
    // zero-mode chmod, which root bypasses under Docker/CI.
    test('A7: a failure writing ROADMAP.md (first in the atomic set) leaves STATE.md and REQUIREMENTS.md untouched', (t) => {
      setupPhase3517Project(tmpDir);
      const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
      const reqPath = path.join(tmpDir, '.planning', 'REQUIREMENTS.md');
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      const before = {
        roadmap: fs.readFileSync(roadmapPath, 'utf8'),
        req: fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8') : null,
        state: fs.readFileSync(statePath, 'utf8'),
      };

      writePassedVerificationForPhase(tmpDir, '5');
      const phaseModule = require('../gsd-core/bin/lib/phase.cjs');
      const originalWriteFileSync = fs.writeFileSync;
      const pathOf = installFdPathResolver(t);
      t.mock.method(fs, 'writeFileSync', function injectedRoadmapWriteFailure(target, ...args) {
        const targetPath = pathOf(target);
        if (isWriteTargetOrTemp(targetPath, roadmapPath)) {
          const err = new Error('injected ROADMAP.md write failure');
          err.code = 'EIO';
          throw err;
        }
        return originalWriteFileSync.call(this, target, ...args);
      });

      assert.throws(
        () => phaseModule.cmdPhaseComplete(stubProjectContext(tmpDir), '5', false),
        /injected ROADMAP\.md write failure/,
      );

      const after = {
        roadmap: fs.readFileSync(roadmapPath, 'utf8'),
        req: fs.existsSync(reqPath) ? fs.readFileSync(reqPath, 'utf8') : null,
        state: fs.readFileSync(statePath, 'utf8'),
      };
      assert.strictEqual(after.roadmap, before.roadmap, 'ROADMAP.md must be unchanged');
      assert.strictEqual(after.req, before.req, 'REQUIREMENTS.md must be unchanged');
      assert.strictEqual(after.state, before.state, 'STATE.md must be unchanged — none of the three partially written');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // ADR-3408 §8.5 Matrix B (#3471): cmdPhaseComplete's preservation is now
  // visible via `preservation_warnings` (D2 — #3374's "warnings: []"
  // complaint, on the exact command it was filed against). Design:
  // .gsd/phase/refactor-3471-stale-but-present/40-design.md. Matrix:
  // .gsd/phase/refactor-3471-stale-but-present/50-test-matrix.md section B.
  // Reuses setupPhase3517Project/runSdkQuery/writePassedVerificationForPhase
  // from this same folded block (bug #3517 fixture).
  // ─────────────────────────────────────────────────────────────────────────

  describe('ADR-3408 §8.5 Matrix B (#3471): cmdPhaseComplete preservation visibility (D2)', () => {
    let tmpDir;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3471-b-'));
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    // B1 — consumer-level (ADR-3180 Decision 4(c)): a curated field the
    // transition never touches (its body source is unchanged this write)
    // must be named in `preservation_warnings`, closing #3374's exact
    // "warnings: []" silence for the command it was filed against.
    test('B1: cmdPhaseComplete names the field it preserved in preservation_warnings', () => {
      setupPhase3517Project(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const before = fs.readFileSync(statePath, 'utf8');
      fs.writeFileSync(statePath, before.replace(/^gsd_state_version: 1\.0$/m, 'gsd_state_version: 1.0\npaused_at: "curated pause note — must survive"'));

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      assert.ok(Array.isArray(r.data.preservation_warnings), 'preservation_warnings must be an array');
      assert.deepStrictEqual(
        r.data.preservation_warnings,
        [{ field: 'paused_at', reason: 'preserved-over-disagreeing-derived' }],
      );
    });

    // B2 — negative: no false alarm. When nothing is preserved (no
    // disagreeing curated field), `preservation_warnings` must be empty, not
    // populated with a phantom entry.
    test('B2: cmdPhaseComplete emits an empty preservation_warnings when nothing was preserved', () => {
      setupPhase3517Project(tmpDir);

      const r = runSdkQuery(['phase.complete', '5'], tmpDir);
      assert.ok(r.success, `call failed: ${r.error}`);

      assert.deepStrictEqual(r.data.preservation_warnings, []);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// regression: bug #3601 — phase remove preserves peer-depth decimal sections
// (consolidated from tests/bug-3601-phase-remove-preserves-decimal-sections.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

{
  process.env.GSD_TEST_MODE = '1';

  function writeRoadmapForRemove(tmpDir, body) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), body);
  }
  function writeStateForRemove(tmpDir, version) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\nmilestone: ${version}\n---\n`,
    );
  }
  function ensurePhaseDir(tmpDir, name) {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', name), { recursive: true });
  }
  function getPhase(tmpDir, phaseNum) {
    const r = runGsdTools(['roadmap', 'get-phase', phaseNum, '--json'], tmpDir);
    if (!r.success) return { found: false, error: r.error };
    return JSON.parse(r.output);
  }

  describe('bug #3601: phase remove preserves peer-depth decimal sections', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = createTempProject('bug-3601-');
    });
    afterEach(() => {
      cleanup(tmpDir);
    });

    test('removing Phase 2 preserves peer-depth Phase 2.1 and renumbers Phase 3 → 2', () => {
      writeStateForRemove(tmpDir, 'v1.0.0');
      writeRoadmapForRemove(
        tmpDir,
        [
          '# Roadmap',
          '',
          '## Current Milestone: v1.0.0 - Test',
          '',
          '### Phase 2: Parent',
          '**Goal:** RemoveMeGoal',
          '',
          '### Phase 2.1: Follow-up',
          '**Goal:** PreserveDecimalGoal',
          '',
          '### Phase 3: Trailing',
          '**Goal:** PreserveTrailingGoal',
          '',
        ].join('\n'),
      );
      ensurePhaseDir(tmpDir, '02-parent');
      ensurePhaseDir(tmpDir, '02.1-follow-up');
      ensurePhaseDir(tmpDir, '03-trailing');

      const r = runGsdTools(['phase', 'remove', '2'], tmpDir);
      assert.ok(r.success, `phase remove failed: ${r.error || r.output}`);

      const decimal = getPhase(tmpDir, '2.1');
      assert.strictEqual(decimal.found, true, 'Phase 2.1 deleted alongside Phase 2');
      assert.strictEqual(decimal.phase_name, 'Follow-up');
      assert.strictEqual(decimal.goal, 'PreserveDecimalGoal');

      const renumbered = getPhase(tmpDir, '2');
      assert.strictEqual(renumbered.found, true);
      assert.strictEqual(renumbered.phase_name, 'Trailing');
      assert.strictEqual(
        renumbered.goal,
        'PreserveTrailingGoal',
        'Phase 3 → Phase 2 renumber did not carry the right section content',
      );

      const parentLookup = getPhase(tmpDir, '3');
      assert.notStrictEqual(
        parentLookup.goal,
        'RemoveMeGoal',
        'removed parent goal reappeared under a phase header',
      );
    });

    test('removing Phase 5 preserves Phase 5.1 and Phase 5.2 (multiple peer decimals)', () => {
      writeStateForRemove(tmpDir, 'v1.0.0');
      writeRoadmapForRemove(
        tmpDir,
        [
          '# Roadmap',
          '',
          '## Current Milestone: v1.0.0 - Test',
          '',
          '### Phase 5: Parent',
          '**Goal:** RemoveParent',
          '',
          '### Phase 5.1: First child',
          '**Goal:** ChildAGoal',
          '',
          '### Phase 5.2: Second child',
          '**Goal:** ChildBGoal',
          '',
          '### Phase 6: Tail',
          '**Goal:** TailGoal',
          '',
        ].join('\n'),
      );
      ensurePhaseDir(tmpDir, '05-parent');
      ensurePhaseDir(tmpDir, '05.1-first-child');
      ensurePhaseDir(tmpDir, '05.2-second-child');
      ensurePhaseDir(tmpDir, '06-tail');

      const r = runGsdTools(['phase', 'remove', '5'], tmpDir);
      assert.ok(r.success);

      const decimalA = getPhase(tmpDir, '5.1');
      assert.strictEqual(decimalA.found, true, 'Phase 5.1 deleted');
      assert.strictEqual(decimalA.goal, 'ChildAGoal');

      const decimalB = getPhase(tmpDir, '5.2');
      assert.strictEqual(decimalB.found, true, 'Phase 5.2 deleted');
      assert.strictEqual(decimalB.goal, 'ChildBGoal');

      const tail = getPhase(tmpDir, '5');
      assert.strictEqual(tail.found, true);
      assert.strictEqual(tail.goal, 'TailGoal', 'Phase 6 → Phase 5 renumber misfired');
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // regression: bug #3602 — phase remove renumbers slugged plan references
  // (consolidated from tests/bug-3602-phase-remove-renumbers-slugged-plan-refs.test.cjs)
  // ─────────────────────────────────────────────────────────────────────────────

  function ensurePlanFile(tmpDir, phaseDirName, planName) {
    const p = path.join(tmpDir, '.planning', 'phases', phaseDirName, planName);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '# Plan\n');
  }

  describe('bug #3602: phase remove renumbers slugged plan references in ROADMAP', () => {
    let tmpDir;
    beforeEach(() => {
      tmpDir = createTempProject('bug-3602-');
    });
    afterEach(() => {
      cleanup(tmpDir);
    });

    test('slugged PLAN reference (07-01-cherry-pick-foundation-PLAN.md) is renumbered to 06-01-…', () => {
      writeStateForRemove(tmpDir, 'v1.0.0');
      writeRoadmapForRemove(
        tmpDir,
        [
          '# Roadmap',
          '',
          '## Current Milestone: v1.0.0',
          '',
          '### Phase 6: Old Work',
          '**Goal:** RemoveThisGoal',
          '',
          '### Phase 7: New Work',
          '**Goal:** Plans: 07-01-cherry-pick-foundation-PLAN.md and 07-02-finish-it-SUMMARY.md',
          '',
        ].join('\n'),
      );
      ensurePhaseDir(tmpDir, '06-old');
      ensurePhaseDir(tmpDir, '07-new');
      ensurePlanFile(tmpDir, '07-new', '07-01-cherry-pick-foundation-PLAN.md');
      ensurePlanFile(tmpDir, '07-new', '07-02-finish-it-SUMMARY.md');

      const r = runGsdTools(['phase', 'remove', '6'], tmpDir);
      assert.ok(r.success, `phase remove failed: ${r.error || r.output}`);

      const phase6 = getPhase(tmpDir, '6');
      assert.strictEqual(phase6.found, true);
      assert.strictEqual(phase6.phase_name, 'New Work');
      assert.ok(
        phase6.goal.includes('06-01-cherry-pick-foundation-PLAN.md'),
        `Plans reference for slugged PLAN was not renumbered. Goal: ${phase6.goal}`,
      );
      assert.ok(
        phase6.goal.includes('06-02-finish-it-SUMMARY.md'),
        `Plans reference for slugged SUMMARY was not renumbered. Goal: ${phase6.goal}`,
      );
      assert.ok(
        !phase6.goal.includes('07-01'),
        `stale 07-01 prefix remains in ROADMAP. Goal: ${phase6.goal}`,
      );
      assert.ok(
        !phase6.goal.includes('07-02'),
        `stale 07-02 prefix remains in ROADMAP. Goal: ${phase6.goal}`,
      );
    });

    test('compact PLAN/SUMMARY reference (07-01-PLAN.md) still renumbers (#3601 contract preserved)', () => {
      writeStateForRemove(tmpDir, 'v1.0.0');
      writeRoadmapForRemove(
        tmpDir,
        [
          '# Roadmap',
          '',
          '## Current Milestone: v1.0.0',
          '',
          '### Phase 6: Old',
          '**Goal:** RemoveGoal',
          '',
          '### Phase 7: New',
          '**Goal:** Plans: 07-01-PLAN.md and 07-02-SUMMARY.md',
          '',
        ].join('\n'),
      );
      ensurePhaseDir(tmpDir, '06-old');
      ensurePhaseDir(tmpDir, '07-new');
      ensurePlanFile(tmpDir, '07-new', '07-01-PLAN.md');
      ensurePlanFile(tmpDir, '07-new', '07-02-SUMMARY.md');

      const r = runGsdTools(['phase', 'remove', '6'], tmpDir);
      assert.ok(r.success);

      const phase6 = getPhase(tmpDir, '6');
      assert.strictEqual(phase6.found, true);
      assert.ok(phase6.goal.includes('06-01-PLAN.md'));
      assert.ok(phase6.goal.includes('06-02-SUMMARY.md'));
      assert.ok(!phase6.goal.includes('07-01-PLAN.md'));
      assert.ok(!phase6.goal.includes('07-02-SUMMARY.md'));
    });

    test('does NOT renumber values that look like phase-plan tokens but are not (e.g. 2026-01-01 dates)', () => {
      writeStateForRemove(tmpDir, 'v1.0.0');
      writeRoadmapForRemove(
        tmpDir,
        [
          '# Roadmap',
          '',
          '## Current Milestone: v1.0.0',
          '',
          '### Phase 6: Old',
          '**Goal:** RemoveGoal',
          '',
          '### Phase 7: Date safety',
          '**Goal:** Created 2026-01-01 and tagged v1-2-3 — must not renumber',
          '',
        ].join('\n'),
      );
      ensurePhaseDir(tmpDir, '06-old');
      ensurePhaseDir(tmpDir, '07-new');

      const r = runGsdTools(['phase', 'remove', '6'], tmpDir);
      assert.ok(r.success);

      const phase6 = getPhase(tmpDir, '6');
      assert.strictEqual(phase6.found, true);
      assert.ok(
        phase6.goal.includes('2026-01-01'),
        `ISO date 2026-01-01 was wrongly modified. Goal: ${phase6.goal}`,
      );
      assert.ok(
        phase6.goal.includes('v1-2-3'),
        `version-tag v1-2-3 was wrongly modified. Goal: ${phase6.goal}`,
      );
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// feature: phase complete auto-prune (#2087)
// (consolidated from tests/phase-complete-auto-prune.test.cjs)
// ─────────────────────────────────────────────────────────────────────────────

{
  function writeConfigForAutoPrune(tmpDir, config) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(config, null, 2));
  }

  function writeStateMdForAutoPrune(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), content);
  }

  function readStateMdForAutoPrune(tmpDir) {
    return fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
  }

  function writeRoadmapForAutoPrune(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), content);
  }

  function setupPhaseForAutoPrune(tmpDir, phaseNum, planCount) {
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    const phaseDir = path.join(phasesDir, `${String(phaseNum).padStart(2, '0')}-test-phase`);
    fs.mkdirSync(phaseDir, { recursive: true });

    for (let i = 1; i <= planCount; i++) {
      const planId = `${String(phaseNum).padStart(2, '0')}-${String(i).padStart(2, '0')}`;
      fs.writeFileSync(path.join(phaseDir, `${planId}-PLAN.md`), `# Plan ${planId}\n`);
      fs.writeFileSync(path.join(phaseDir, `${planId}-SUMMARY.md`), `# Summary ${planId}\n`);
    }
  }

  describe('phase complete auto-prune (#2087)', () => {
    const { transitionCore } = require('../gsd-core/bin/lib/state-transition.cjs');
    const { realClock } = require('../gsd-core/bin/lib/clock.cjs');
    let tmpDir;

    beforeEach(() => {
      tmpDir = createTempProject();
    });

    afterEach(() => {
      cleanup(tmpDir);
    });

    test('prunes STATE.md automatically when auto_prune_state is true', () => {
      writeConfigForAutoPrune(tmpDir, {
        workflow: { auto_prune_state: true },
      });

      writeStateMdForAutoPrune(tmpDir, [
        '# Session State',
        '',
        '**Current Phase:** 6',
        '**Status:** Executing',
        '',
        '## Decisions',
        '',
        '- [Phase 1]: Old decision from phase 1',
        '- [Phase 2]: Old decision from phase 2',
        '- [Phase 5]: Recent decision',
        '- [Phase 6]: Current decision',
        '',
      ].join('\n'));

      writeRoadmapForAutoPrune(tmpDir, [
        '# Roadmap',
        '',
        '## Phase 6: Test Phase',
        '',
        '**Plans:** 0/2',
        '',
      ].join('\n'));

      setupPhaseForAutoPrune(tmpDir, 6, 2);

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.auto_pruned, true, 'the prune moved entries');
      assert.strictEqual('auto_prune_error' in out, false, '#5831: no error field when auto-prune succeeds');

      const newState = readStateMdForAutoPrune(tmpDir);
      assert.doesNotMatch(newState, /\[Phase 1\]: Old decision/);
      assert.doesNotMatch(newState, /\[Phase 2\]: Old decision/);
      assert.match(newState, /\[Phase 5\]: Recent decision/);
      assert.match(newState, /\[Phase 6\]: Current decision/);
    });

    test('#5831: a failed auto-prune reports auto_pruned false and keeps every entry in STATE.md', () => {
      writeConfigForAutoPrune(tmpDir, { workflow: { auto_prune_state: true } });
      const oldDecisions = ['- [Phase 1]: Old decision from phase 1', '- [Phase 2]: Old decision from phase 2'];
      writeStateMdForAutoPrune(tmpDir, [
        '# Session State', '', '**Current Phase:** 6', '**Status:** Executing', '',
        '## Decisions', '', ...oldDecisions, '- [Phase 6]: Current decision', '',
      ].join('\n'));
      writeRoadmapForAutoPrune(tmpDir, ['# Roadmap', '', '## Phase 6: Test Phase', '', '**Plans:** 0/2', ''].join('\n'));
      setupPhaseForAutoPrune(tmpDir, 6, 2);
      fs.mkdirSync(path.join(tmpDir, '.planning', 'STATE-ARCHIVE.md')); // the archive is unusable

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `phase complete must not fail on a best-effort auto-prune: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.auto_pruned, false);
      assert.strictEqual(typeof out.auto_prune_error, 'string', 'the failure is reported, not swallowed');
      assert.ok(out.auto_prune_error.length > 0);
      assert.strictEqual(out.has_warnings, true);
      assert.strictEqual(out.warnings.filter(w => w.startsWith('auto-prune of STATE.md failed')).length, 1,
        'one advisory warning names the failed auto-prune');

      const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
      const prunable = transitionCore(state, { kind: 'prune', cutoff: 2 }, { clock: realClock }).data.archivedSections;
      assert.deepStrictEqual(prunable.map(s => ({ section: s.section, lines: s.lines })),
        [{ section: 'Decisions', lines: oldDecisions }], 'the old decisions are still in STATE.md');
    });

    test('#5831: an auto-prune that archives nothing reports auto_pruned false and no error', () => {
      writeConfigForAutoPrune(tmpDir, { workflow: { auto_prune_state: true } });
      writeStateMdForAutoPrune(tmpDir, [
        '# Session State', '', '**Current Phase:** 6', '**Status:** Executing', '',
        '## Decisions', '', '- [Phase 6]: Current decision', '',
      ].join('\n'));
      writeRoadmapForAutoPrune(tmpDir, ['# Roadmap', '', '## Phase 6: Test Phase', '', '**Plans:** 0/2', ''].join('\n'));
      setupPhaseForAutoPrune(tmpDir, 6, 2);

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.auto_pruned, false, 'a no-op prune is not reported as pruned');
      assert.strictEqual('auto_prune_error' in out, false);
      assert.match(readStateMdForAutoPrune(tmpDir), /\[Phase 6\]: Current decision/);
    });

    test('#5831: an invalid config.json is not an auto-prune failure: no auto_prune_error and no warning', () => {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), '{ not json');
      writeStateMdForAutoPrune(tmpDir, [
        '# Session State', '', '**Current Phase:** 6', '**Status:** Executing', '',
        '## Decisions', '', '- [Phase 1]: Old decision from phase 1', '- [Phase 6]: Current decision', '',
      ].join('\n'));
      writeRoadmapForAutoPrune(tmpDir, ['# Roadmap', '', '## Phase 6: Test Phase', '', '**Plans:** 0/2', ''].join('\n'));
      setupPhaseForAutoPrune(tmpDir, 6, 2);

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.auto_pruned, false);
      assert.strictEqual('auto_prune_error' in out, false, 'a config read/parse failure is not reported as an auto-prune failure');
      assert.strictEqual(out.warnings.filter(w => w.startsWith('auto-prune of STATE.md failed')).length, 0, 'no auto-prune warning');
      assert.match(readStateMdForAutoPrune(tmpDir), /\[Phase 1\]: Old decision/, 'nothing was pruned');
    });

    test('does NOT prune when auto_prune_state is false (default)', () => {
      writeConfigForAutoPrune(tmpDir, {
        workflow: { auto_prune_state: false },
      });

      writeStateMdForAutoPrune(tmpDir, [
        '# Session State',
        '',
        '**Current Phase:** 6',
        '**Status:** Executing',
        '',
        '## Decisions',
        '',
        '- [Phase 1]: Old decision from phase 1',
        '- [Phase 5]: Recent decision',
        '- [Phase 6]: Current decision',
        '',
      ].join('\n'));

      writeRoadmapForAutoPrune(tmpDir, [
        '# Roadmap',
        '',
        '## Phase 6: Test Phase',
        '',
        '**Plans:** 0/2',
        '',
      ].join('\n'));

      setupPhaseForAutoPrune(tmpDir, 6, 2);

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);

      const newState = readStateMdForAutoPrune(tmpDir);
      assert.match(newState, /\[Phase 1\]: Old decision/);
    });

    test('does NOT prune when auto_prune_state is absent from config', () => {
      writeConfigForAutoPrune(tmpDir, {
        workflow: {},
      });

      writeStateMdForAutoPrune(tmpDir, [
        '# Session State',
        '',
        '**Current Phase:** 6',
        '**Status:** Executing',
        '',
        '## Decisions',
        '',
        '- [Phase 1]: Old decision from phase 1',
        '- [Phase 6]: Current decision',
        '',
      ].join('\n'));

      writeRoadmapForAutoPrune(tmpDir, [
        '# Roadmap',
        '',
        '## Phase 6: Test Phase',
        '',
        '**Plans:** 0/2',
        '',
      ].join('\n'));

      setupPhaseForAutoPrune(tmpDir, 6, 2);

      const result = runVerifiedPhaseComplete('phase complete 6', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);

      const newState = readStateMdForAutoPrune(tmpDir);
      assert.match(newState, /\[Phase 1\]: Old decision/);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// bug #1229: phase.add bullet-only phase collision
// ─────────────────────────────────────────────────────────────────────────────

// Count canonical Phase N entries in roadmap content (header or bullet form).
// Only counts "### Phase N:" headers and "- [ ] **Phase N:" bullet entries.
// Does NOT count references like "**Depends on:** Phase N".
function countBug1229PhaseNumber(roadmapContent, n) {
  let count = 0;
  const headerRe = new RegExp('^#{2,4}\\s*Phase\\s+' + n + '[A-Z]?(?:\\.\\d+)*:', 'gim');
  const bulletRe = new RegExp(
    '^[ \\t]*-[ \\t]*\\[[^\\]]*\\][ \\t]*\\*{0,2}Phase[ \\t]+' + n + '(?=[:.\\ \\t*]|$)',
    'gim',
  );
  const headerMatches = roadmapContent.match(headerRe);
  const bulletMatches = roadmapContent.match(bulletRe);
  if (headerMatches) count += headerMatches.length;
  if (bulletMatches) count += bulletMatches.length;
  return count;
}

describe('bug #1229: phase.add must count bullet-only phases to avoid number collision', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('bullet-only Phase 11 is counted: next add gets Phase 12, not 11', () => {
    // ROADMAP has Phases 1-3 as full sections and Phase 11 as bullet-only.
    // Before the fix, maxPhase resolved to 3 (header scan) and phase.add
    // silently produced Phase 4, then on a second add would produce Phase 11
    // — or if headers went to 10, it would produce Phase 11 colliding with
    // the existing bullet.
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 1: Foundation**',
      '- [ ] **Phase 2: Core**',
      '- [x] **Phase 3: Done**',
      '- [ ] **Phase 11: Communications / Zoho Sync**',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Build foundations',
      '',
      '### Phase 2: Core',
      '',
      '**Goal:** Core work',
      '',
      '### Phase 3: Done',
      '',
      '**Goal:** Completed work',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    // Create disk dirs for phases 1, 2, 3 (not 11 -- that is bullet-only)
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-core'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '03-done'), { recursive: true });

    const result = runGsdTools('phase add New Feature', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      12,
      `Expected phase 12 (bullet-only Phase 11 must be counted), got ${output.phase_number}`,
    );

    // Verify no duplicate Phase 11 written
    const updatedRoadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const phase11Count = countBug1229PhaseNumber(updatedRoadmap, 11);
    assert.ok(
      phase11Count === 1,
      `ROADMAP must have exactly 1 occurrence of Phase 11 (no duplicate), found ${phase11Count}`,
    );

    // Verify Phase 12 was written
    assert.ok(
      updatedRoadmap.includes('### Phase 12:'),
      'ROADMAP must contain new ### Phase 12: entry',
    );

    // Verify directory was created at 12, not 11
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '12-new-feature')),
      'phases/12-new-feature directory must be created',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '11-new-feature')),
      'phases/11-new-feature must NOT be created (collision guard)',
    );
  });

  // Phase 6 (#5007): cmdPhaseAdd's header-counting regex migrated onto
  // buildPhaseHeadingScanRegex (LABEL_ONLY, no convention argument) — a
  // bracket-tagged header must stay unrecognized before and after, same as
  // the collectSiblingWorktreePhaseNums migration above.
  test('#5007: a bracket-tagged header is not counted (LABEL_ONLY parity)', () => {
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### [GSD.01] Phase 5: Bracket-tagged',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 6: Untagged',
      '',
      '**Goal:** Build',
      '',
      '---',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add New Feature', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      7,
      'bracket-tagged Phase 5 is invisible to the counter (max seen is untagged Phase 6) — next is 7',
    );
  });

  test('[x] checkbox variant bullet phase is counted', () => {
    // Phase 5 exists only as a [x] bullet (completed, no dir, no header)
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 2: API',
      '',
      '**Goal:** Build',
      '',
      '### Phase 3: UI',
      '',
      '**Goal:** Interfaces',
      '',
      '### Phase 4: Deploy',
      '',
      '**Goal:** Ship it',
      '',
      '- [x] **Phase 5: Post-launch Cleanup**',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add Follow-up Work', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      6,
      `Expected phase 6 ([x] bullet-only Phase 5 must be counted), got ${output.phase_number}`,
    );
  });

  test('[~] checkbox variant bullet phase is counted', () => {
    // Phase 7 exists only as a [~] bullet (in-progress, no dir, no header)
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '- [~] **Phase 7: Partial Work**',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add Next Phase', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      8,
      `Expected phase 8 ([~] bullet-only Phase 7 must be counted), got ${output.phase_number}`,
    );
  });

  test('baseline: no bullet-only phases -- existing behavior preserved', () => {
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 2: API',
      '',
      '**Goal:** Build',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add Third Phase', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      3,
      `Expected phase 3 (normal sequential add), got ${output.phase_number}`,
    );
  });

  test('bullet without ** bold markers is counted', () => {
    // Phase 6 as plain bullet without ** markdown bold
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 2: Core',
      '',
      '**Goal:** Core',
      '',
      '- [ ] Phase 6: Plain bullet no bold',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add Another Phase', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      7,
      `Expected phase 7 (plain-bullet Phase 6 must be counted), got ${output.phase_number}`,
    );
  });

  test('titleless bold bullet "- [ ] **Phase 11**" is counted: next add gets Phase 12', () => {
    // Regression for the adversarial-review finding: the original bulletPattern
    // required a colon or whitespace after the digits, so "- [ ] **Phase 11**"
    // (bold-close immediately after the number) was silently skipped and phase.add
    // would assign Phase 11 again — the exact collision class bug #1229 fixes.
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 2: Core',
      '',
      '**Goal:** Core',
      '',
      '- [ ] **Phase 11**',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add Titleless Bold Follow-up', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      12,
      `Expected phase 12 (titleless bold bullet "**Phase 11**" must be counted), got ${output.phase_number}`,
    );

    const updatedRoadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      updatedRoadmap.includes('### Phase 12:'),
      'ROADMAP must contain new ### Phase 12: entry',
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '12-titleless-bold-follow-up')),
      'phases/12-titleless-bold-follow-up directory must be created',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '11-titleless-bold-follow-up')),
      'phases/11-titleless-bold-follow-up must NOT be created (collision guard)',
    );
  });

  test('EOL bullet "- [ ] Phase 11" (no title, no bold) is counted: next add gets Phase 12', () => {
    // Regression: "- [ ] Phase 11" at end-of-line was not matched by the original
    // pattern whose trailing [:\s] requires at least one character after the digits.
    const roadmap = [
      '# Roadmap v1.0',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Setup',
      '',
      '### Phase 2: Core',
      '',
      '**Goal:** Core',
      '',
      '- [ ] Phase 11',
      '',
      '---',
    ].join('\n');

    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    const result = runGsdTools('phase add EOL Follow-up', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.phase_number,
      12,
      `Expected phase 12 (EOL bullet "Phase 11" must be counted), got ${output.phase_number}`,
    );

    const updatedRoadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      updatedRoadmap.includes('### Phase 12:'),
      'ROADMAP must contain new ### Phase 12: entry',
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'phases', '12-eol-follow-up')),
      'phases/12-eol-follow-up directory must be created',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'phases', '11-eol-follow-up')),
      'phases/11-eol-follow-up must NOT be created (collision guard)',
    );
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/247-phase-uat-passed.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:247-phase-uat-passed (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Integration tests for `phase uat-passed <N>` CLI command.
 * Issue #247 — phase uat-passed predicate
 *
 * Tests the full dispatch path: gsd-tools → phase-command-router → phase.cmdPhaseUatPassed
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Set up a minimal project with a phase directory and ROADMAP so that
 * findPhaseInternal(ctx, phaseNum) can resolve it.
 * Returns { tmpDir, phaseDir }.
 */
function setupProject(phaseSlug = '01-feature') {
  const tmpDir = createTempProject();
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'),
    [
      '# Roadmap',
      '',
      '- [ ] Phase 1: Feature',
      '',
      '### Phase 1: Feature',
      '**Goal:** Build feature',
      '**Plans:** 1 plans',
      '',
    ].join('\n'),
  );
  const phaseDir = path.join(tmpDir, '.planning', 'phases', phaseSlug);
  fs.mkdirSync(phaseDir, { recursive: true });
  return { tmpDir, phaseDir };
}

function writeUatFile(phaseDir, filename, content) {
  fs.writeFileSync(path.join(phaseDir, filename), content, 'utf-8');
}

function setMtime(filePath, time) {
  fs.utimesSync(filePath, time, time);
}

function makePassingUat() {
  return [
    '---',
    'status: passed',
    '---',
    '',
    '# UAT Results',
    '',
    '### 1. Login works',
    'expected: User logs in successfully',
    'result: passed',
    '',
  ].join('\n');
}

function makePendingUat() {
  return [
    '---',
    'status: partial',
    '---',
    '',
    '# UAT Results',
    '',
    '### 1. Login works',
    'expected: User logs in successfully',
    'result: passed',
    '',
    '### 2. Logout works',
    'expected: User logs out successfully',
    'result: pending',
    '',
  ].join('\n');
}

function makeFencedFalsePositiveUat() {
  // Only "result: passed" lines are inside a fenced block.
  // The real test has result: pending → should evaluate to passed:false.
  return [
    '---',
    'status: partial',
    '---',
    '',
    '# UAT Results',
    '',
    '## Example (do not run)',
    '```',
    '### 1. Test',
    'expected: Example',
    'result: passed',
    '```',
    '',
    '### 1. Real Test',
    'expected: The thing works',
    'result: pending',
    '',
  ].join('\n');
}

// ─── Basic pass/fail cases ─────────────────────────────────────────────────────

describe('phase uat-passed — basic pass/fail', () => {
  let tmpDir;
  let phaseDir;

  beforeEach(() => {
    ({ tmpDir, phaseDir } = setupProject('01-feature'));
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('passing UAT → passed:true with correct JSON shape', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePassingUat());
    const result = runGsdTools('phase uat-passed 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}\nOutput: ${result.output}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, true);
    assert.strictEqual(out.phase, '1');
    assert.ok(Array.isArray(out.uat_files), 'uat_files must be an array');
    assert.ok(Array.isArray(out.verification_files), 'verification_files must be an array');
    assert.ok(Array.isArray(out.checks), 'checks must be an array');
    assert.ok(Array.isArray(out.blockers), 'blockers must be an array');
    assert.ok(out.policy && typeof out.policy.require_verification === 'boolean',
      'policy.require_verification must be a boolean');
    assert.strictEqual(typeof out.no_uat_artifacts, 'boolean', 'no_uat_artifacts must be a boolean');
    assert.strictEqual(out.no_uat_artifacts, false, 'no_uat_artifacts must be false when checks exist');
    assert.strictEqual(out.blockers.length, 0);
  });

  test('pending UAT → passed:false', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePendingUat());
    const result = runGsdTools('phase uat-passed 1', tmpDir);
    assert.strictEqual(result.exitCode, 1, `failing uat-passed verdict exits 1 (verdict negative, #5170): ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, false);
    assert.strictEqual(out.phase, '1');
    assert.ok(out.blockers.length > 0, 'Should have blockers for pending test');
  });

  test('false-positive only (fenced block) → passed:false', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makeFencedFalsePositiveUat());
    const result = runGsdTools('phase uat-passed 1', tmpDir);
    assert.strictEqual(result.exitCode, 1, `failing uat-passed verdict exits 1 (verdict negative, #5170): ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, false,
      'result:passed inside a fenced block must not flip the predicate to passed');
  });

  test('no UAT files → passed:false + no_uat_artifacts:true (fail-closed, no vacuous pass)', () => {
    // Phase directory exists but has no UAT files — fail-closed: absence is NOT a pass
    const result = runGsdTools('phase uat-passed 1', tmpDir);
    assert.strictEqual(result.exitCode, 1, `failing uat-passed verdict exits 1 (verdict negative, #5170): ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, false,
      'Phase with no UAT files must NOT vacuously pass — fail-closed predicate');
    assert.strictEqual(out.no_uat_artifacts, true,
      'no_uat_artifacts must be true when no UAT items found');
    assert.deepStrictEqual(out.uat_files, []);
  });
});

// ─── --require-verification flag ──────────────────────────────────────────────

describe('phase uat-passed — --require-verification flag', () => {
  let tmpDir;
  let phaseDir;

  beforeEach(() => {
    ({ tmpDir, phaseDir } = setupProject('01-feature'));
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('--require-verification with no verification file → passed:false', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePassingUat());
    const result = runGsdTools('phase uat-passed 1 --require-verification', tmpDir);
    assert.strictEqual(result.exitCode, 1, `failing uat-passed verdict exits 1 (verdict negative, #5170): ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, false,
      'require-verification with no verification file should fail');
    assert.strictEqual(out.policy.require_verification, true);
    assert.ok(out.blockers.some(b => /verification required/i.test(b)),
      `Expected verification-required blocker, got: ${JSON.stringify(out.blockers)}`);
  });

  test('--require-verification with passing verification → passed:true', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePassingUat());
    writeUatFile(phaseDir, 'feature-VERIFICATION.md', '---\nstatus: passed\n---\n\nVerified OK.');
    const result = runGsdTools('phase uat-passed 1 --require-verification', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, true);
    assert.strictEqual(out.policy.require_verification, true);
  });

  test('--require-verification with stale passed verification → passed:false', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePassingUat());
    const verificationPath = path.join(phaseDir, 'feature-VERIFICATION.md');
    const summaryPath = path.join(phaseDir, 'feature-SUMMARY.md');
    writeUatFile(phaseDir, 'feature-VERIFICATION.md', '---\nstatus: passed\n---\n\nVerified OK.');
    writeUatFile(phaseDir, 'feature-SUMMARY.md', '# Summary\n\nImplementation changed after verification.\n');
    const now = new Date();
    setMtime(verificationPath, new Date(now.getTime() - 60_000));
    setMtime(summaryPath, now);

    const result = runGsdTools('phase uat-passed 1 --require-verification', tmpDir);
    assert.strictEqual(result.exitCode, 1, `failing uat-passed verdict exits 1 (verdict negative, #5170): ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.passed, false);
    assert.ok(
      out.blockers.some(b => /verification status=stale/i.test(b)),
      `Expected stale-verification blocker, got: ${JSON.stringify(out.blockers)}`,
    );
  });

  // #5118: `complete` is outside the closed VerificationStatus writer set —
  // a hard error from the owner (verification_status_invalid), never a
  // routed "not passed" answer.
  test('--require-verification with non-canonical complete verification → verification_status_invalid (#5118)', () => {
    writeUatFile(phaseDir, 'feature-UAT.md', makePassingUat());
    writeUatFile(phaseDir, 'feature-VERIFICATION.md', '---\nstatus: complete\n---\n\nLegacy OK.');
    const result = runGsdTools(['--json-errors', 'phase', 'uat-passed', '1', '--require-verification'], tmpDir);
    assert.strictEqual(result.success, false, `an out-of-set report status must not answer: ${result.output}`);
    const envelope = JSON.parse(String(result.error).trim().split(/\r?\n/).filter(Boolean).pop());
    assert.strictEqual(envelope.reason, 'verification_status_invalid');
  });
});

// ─── Error cases ──────────────────────────────────────────────────────────────

describe('phase uat-passed — error cases', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    // Write a minimal ROADMAP so phase 1 exists
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 1: Feature',
        '**Goal:** Build feature',
        '',
      ].join('\n'),
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-feature'), { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('missing phase number → error message', () => {
    const result = runGsdTools('phase uat-passed', tmpDir);
    assert.ok(!result.success, 'Should fail with no phase number');
    assert.ok(
      result.error.includes('phase number required') ||
      result.error.includes('Available:'),
      `Expected phase-number-required error, got: ${result.error}`,
    );
  });

  test('unknown phase number → error message', () => {
    const result = runGsdTools('phase uat-passed 99', tmpDir);
    assert.ok(!result.success, 'Should fail for unknown phase');
    assert.ok(
      result.error.includes('not found') || result.error.includes('99'),
      `Expected not-found error, got: ${result.error}`,
    );
  });

  test('unknown flag (typo --require-verifcation) → InvalidArgs error, not silent pass', () => {
    const result = runGsdTools('phase uat-passed 1 --require-verifcation', tmpDir);
    assert.ok(!result.success,
      'Unknown flag must cause an error, not silently pass');
    assert.ok(
      result.error.includes('--require-verifcation') ||
      result.error.includes('does not support') ||
      result.error.includes('invalid'),
      `Expected unknown-flag error, got: ${result.error}`,
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2769-requirements-header-variants.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2769-requirements-header-variants (consolidation epic #1969 B2 #1971)", () => {
/**
 * Regression tests for issue #2769
 *
 * The Requirements header in ROADMAP.md phase blocks renders identically in
 * markdown for three textually distinct forms:
 *
 *   **Requirements:**          colon INSIDE bold delimiters
 *   **Requirements**:          colon OUTSIDE bold delimiters
 *   **Requirements** :         space-then-colon outside bold
 *
 * Two parsers in the codebase used opposing strict regexes — one only
 * matched the outside-colon form (init.cjs / init.ts), the other only the
 * inside-colon form (phase.cjs `cmdPhaseComplete` REQUIREMENTS.md
 * traceability sweep). Both must accept all three variants so phase
 * metadata propagation is robust to authoring style.
 *
 * Tests for the init query side live in `tests/init.test.cjs` (parameterized
 * over the three variants). This file exercises the inverse bug in
 * `phase complete`: the REQUIREMENTS.md checkbox must flip when ROADMAP
 * uses the outside-colon form, which previously was silently skipped.
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('bug #2769: phase complete ticks REQUIREMENTS.md across header variants', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      ['---', 'current_phase: 1', 'status: executing', '---', '# State', ''].join('\n'),
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const headerVariants = [
    { name: 'colon inside bold (**Requirements:**)', header: '**Requirements:** REQ-001' },
    { name: 'colon outside bold (**Requirements**:)', header: '**Requirements**: REQ-001' },
    { name: 'space before colon (**Requirements** :)', header: '**Requirements** : REQ-001' },
  ];

  for (const variant of headerVariants) {
    test(`flips REQ-001 checkbox in REQUIREMENTS.md when ROADMAP uses ${variant.name}`, () => {
      const phasesDir = path.join(tmpDir, '.planning', 'phases', '01-foundation');
      fs.mkdirSync(phasesDir, { recursive: true });
      fs.writeFileSync(
        path.join(phasesDir, '01-1-PLAN.md'),
        ['---', 'phase: 1', 'plan: 1', '---', '# Plan 1', ''].join('\n'),
      );
      fs.writeFileSync(
        path.join(phasesDir, '01-1-SUMMARY.md'),
        ['---', 'status: complete', '---', '# Summary', 'Done.'].join('\n'),
      );
      fs.writeFileSync(
        path.join(phasesDir, '01-VERIFICATION.md'),
        ['---', 'status: passed', 'score: "1/1"', '---', '# Verification', 'Passed.'].join('\n'),
      );

      const roadmap = [
        '# Roadmap',
        '',
        '### Phase 1: Foundation',
        '',
        '**Goal:** Build core',
        variant.header,
        '**Plans:** 1 plans',
        '',
        'Plans:',
        '- [x] 01-1-PLAN.md',
        '',
        '| Phase | Plans | Status | Completed |',
        '|-------|-------|--------|-----------|',
        '| 1. Foundation | 0/1 | Pending | - |',
      ].join('\n');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

      const requirements = [
        '# Requirements',
        '',
        '## Functional Requirements',
        '',
        '- [ ] **REQ-001**: Core data model',
        '',
        '## Traceability',
        '',
        '| REQ-ID | Phase | Status |',
        '|--------|-------|--------|',
        '| REQ-001 | 1 | Pending |',
      ].join('\n');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), requirements);

      const result = runGsdTools(['phase', 'complete', '1'], tmpDir);
      assert.ok(result.success, `phase complete failed: ${result.error}`);

      const updated = fs.readFileSync(
        path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
        'utf-8',
      );
      assert.match(
        updated,
        /-\s*\[x\]\s*\*\*REQ-001\*\*/,
        `REQ-001 checkbox must be flipped to [x] when ROADMAP header is "${variant.header}". Got:\n${updated}`,
      );
      assert.match(
        updated,
        /\|\s*REQ-001\s*\|\s*1\s*\|\s*Complete\s*\|/,
        `Traceability row for REQ-001 must be marked Complete. Got:\n${updated}`,
      );
    });
  }
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3537-padded-id-against-unpadded-roadmap.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3537-padded-id-against-unpadded-roadmap (consolidation epic #1969 B2 #1971)", () => {
/**
 * Regression tests for bug #3537
 *
 * Phase state verbs must match a canonical phase id against ROADMAP.md prose
 * regardless of zero-padding on either side: the skills pass the padded form
 * (`02.7`) after resolving the phase directory, but human-authored ROADMAP
 * prose is conventionally un-padded (`### Phase 2.7:`, `- [ ] **Phase 2.7:**`).
 *
 * v1.42.1 added `phaseMarkdownRegexSource()` which renders `0*<integer><...>`
 * — padding-tolerant on both sides — but wired it into only 1 of 8 call sites.
 * The other 7 used raw `escapeRegex(phaseNum)` or `0*${escapeRegex(...)}`
 * (tolerated extra padding, not missing), so passing the padded form silently
 * no-op'd and the verbs returned success while ROADMAP.md was unchanged.
 *
 * Parity assertion (per CONTEXT.md DEFECT.GENERATIVE-FIX): for each verb,
 * running with the padded form must produce the same ROADMAP.md as running
 * with the un-padded form against an identical fixture. Per-site fixes
 * without a parity test let the next call-site drift back undetected.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { cleanup, runGsdToolsCaptured } = require('./helpers.cjs');

function run(args, cwd) {
  const r = runGsdToolsCaptured(args, cwd);
  if (r.exitCode === 0) {
    return { stdout: r.stdout, ok: true };
  }
  return {
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    ok: false,
    code: r.exitCode,
  };
}

/**
 * Build a planning fixture with project_code='CK', padded phase directory
 * (`CK-02.7-meta-lead-ads/`), and un-padded ROADMAP prose (`Phase 2.7`).
 * This mirrors the reporter's environment in #3537 exactly.
 */
function setupFixture(tmpDir, opts = {}) {
  const {
    projectCode = 'CK',
    paddedId = '02.7',
    unpaddedId = '2.7',
    extraPhases = [],
  } = opts;

  const planningDir = path.join(tmpDir, '.planning');
  fs.mkdirSync(planningDir, { recursive: true });

  fs.writeFileSync(
    path.join(planningDir, 'config.json'),
    JSON.stringify({ project_code: projectCode })
  );

  fs.writeFileSync(
    path.join(planningDir, 'STATE.md'),
    `---\ncurrent_phase: ${unpaddedId}\nstatus: executing\n---\n# State\n`
  );

  // Padded phase directory with one plan + matching summary so the phase
  // is "complete" for phase-complete and update-plan-progress verbs.
  const phaseDirName = `${projectCode}-${paddedId}-meta-lead-ads`;
  const phaseDir = path.join(planningDir, 'phases', phaseDirName);
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(
    path.join(phaseDir, `${paddedId}-01-PLAN.md`),
    `---\nphase: ${unpaddedId}\nplan: 1\nwave: 1\n---\n# Plan 1\n`
  );
  fs.writeFileSync(
    path.join(phaseDir, `${paddedId}-01-SUMMARY.md`),
    '---\nstatus: complete\n---\n# Summary\nDone.'
  );
  fs.writeFileSync(
    path.join(phaseDir, `${paddedId}-VERIFICATION.md`),
    '---\nstatus: passed\nscore: "1/1"\n---\n# Verification\nPassed.\n'
  );

  const extra = extraPhases
    .map((p) => `- [ ] **Phase ${p.id}: ${p.name}**`)
    .join('\n');

  const roadmap = [
    '# Roadmap',
    '',
    '## v1.0 Milestone',
    '',
    `- [ ] **Phase ${unpaddedId}: Meta Lead Ads**`,
    extra,
    '',
    '## Progress',
    '',
    '| Phase | Plans | Status | Completed |',
    '|-------|-------|--------|-----------|',
    `| ${unpaddedId} Meta Lead Ads | 0/1 | Planned | - |`,
    '',
    `### Phase ${unpaddedId}: Meta Lead Ads`,
    '',
    '**Goal:** ship the thing',
    '**Plans:** 0 plans',
    '',
    'Plans:',
    `- [ ] ${paddedId}-01-PLAN.md`,
    '',
    ...extraPhases.flatMap((p) => [
      `### Phase ${p.id}: ${p.name}`,
      '',
      '**Goal:** stub',
      '**Plans:** 0 plans',
      '',
      'Plans:',
      `- [ ] ${p.id}-01-PLAN.md`,
      '',
    ]),
  ]
    .filter((l) => l !== '')
    .join('\n') + '\n';

  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmap);

  return {
    planningDir,
    roadmapPath: path.join(planningDir, 'ROADMAP.md'),
    phaseDir,
  };
}

/**
 * Run a verb in two parallel fixtures — one passing the padded form, one
 * passing the un-padded form — then compare the resulting ROADMAP.md bytes.
 * Any divergence means the verb's regex did not tolerate padding on at least
 * one side.
 */
function expectParity({ verbWithPadded, verbWithUnpadded, fixtureOpts }) {
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-A-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-B-'));
  try {
    const a = setupFixture(tmpA, fixtureOpts);
    const b = setupFixture(tmpB, fixtureOpts);

    const ra = verbWithPadded(tmpA);
    const rb = verbWithUnpadded(tmpB);

    const aRoadmap = fs.readFileSync(a.roadmapPath, 'utf-8');
    const bRoadmap = fs.readFileSync(b.roadmapPath, 'utf-8');

    return { aRoadmap, bRoadmap, ra, rb };
  } finally {
    cleanup(tmpA);
    cleanup(tmpB);
  }
}

describe('bug #3537: phase verbs accept padded ids against un-padded ROADMAP prose', () => {
  test('phase complete: padded 02.7 and un-padded 2.7 produce identical ROADMAP', () => {
    const { aRoadmap, bRoadmap } = expectParity({
      fixtureOpts: {},
      verbWithPadded: (cwd) => run(['phase', 'complete', '02.7'], cwd),
      verbWithUnpadded: (cwd) => run(['phase', 'complete', '2.7'], cwd),
    });

    assert.equal(
      aRoadmap,
      bRoadmap,
      'padded `02.7` must mutate ROADMAP identically to un-padded `2.7`'
    );
    // And the canonical mutation must have actually happened (otherwise
    // both forms could be silently no-op'ing and still produce identical
    // output — a vacuous parity pass).
    assert.match(
      aRoadmap,
      /- \[x\] \*\*Phase 2\.7:/,
      'overview checkbox should be flipped under both invocations'
    );
  });

  test('roadmap get-phase: padded 02.7 returns the same section as un-padded 2.7', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-get-'));
    try {
      setupFixture(tmp, {});
      const padded = run(['roadmap', 'get-phase', '02.7', '--raw'], tmp);
      const unpadded = run(['roadmap', 'get-phase', '2.7', '--raw'], tmp);

      assert.equal(
        padded.stdout,
        unpadded.stdout,
        'padded and un-padded ids must return identical sections'
      );
      // Non-vacuous guard: both forms must have actually returned a section
      // (the bug we're fixing was that the padded form returned an empty
      // string while reporting success).
      assert.ok(
        padded.stdout.trim().length > 0,
        'verb must return non-empty section under both invocations'
      );
    } finally {
      cleanup(tmp);
    }
  });

  test('phase next-decimal: padded 02 finds decimals in un-padded ROADMAP', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-nd-'));
    try {
      setupFixture(tmp, {
        paddedId: '02.7',
        unpaddedId: '2.7',
      });

      // Padded base `02` must discover the existing decimal `2.7` from the
      // un-padded heading and propose `2.8` (or higher) as next.
      const padded = run(['phase', 'next-decimal', '02', '--raw'], tmp);
      const unpadded = run(['phase', 'next-decimal', '2', '--raw'], tmp);

      assert.equal(
        padded.stdout,
        unpadded.stdout,
        'next-decimal must produce identical JSON for padded and un-padded base'
      );

      // Sanity: the existing 2.7 must be reflected. If the prose-scan regex
      // silently failed to match `Phase 2.7`, the result would skip 2.7 and
      // wrongly propose 2.1 as next. `phase next-decimal --raw` emits the
      // next id as plain text (`02.8`), so trimmed string equality is the
      // typed assertion shape (no raw-text regex matching — lint policy).
      const nextDecimalPadded = padded.stdout.trim();
      assert.notEqual(
        nextDecimalPadded,
        '02.1',
        'must not propose 02.1 when 2.7 already exists in ROADMAP'
      );
      assert.notEqual(
        nextDecimalPadded,
        '2.1',
        'must not propose 2.1 when 2.7 already exists in ROADMAP'
      );
    } finally {
      cleanup(tmp);
    }
  });

  test('phase insert: padded base 02 finds anchor in un-padded ROADMAP', () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-ins-A-'));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-ins-B-'));
    try {
      // Use a phase 2 (no decimal) base so insert proposes 2.1.
      const optsA = {
        paddedId: '02',
        unpaddedId: '2',
      };
      setupFixture(tmpA, optsA);
      setupFixture(tmpB, optsA);

      const padded = run(['phase', 'insert', '02', 'urgent extension'], tmpA);
      const unpadded = run(['phase', 'insert', '2', 'urgent extension'], tmpB);

      // Both invocations should succeed (exit 0) — passing the padded base
      // against un-padded prose used to error "Phase 02 not found".
      assert.ok(
        padded.ok,
        `padded form must succeed, got code=${padded.code}, stderr=${padded.stderr}`
      );
      assert.ok(
        unpadded.ok,
        `un-padded form must succeed, got code=${unpadded.code}`
      );

      const aRoadmap = fs.readFileSync(
        path.join(tmpA, '.planning', 'ROADMAP.md'),
        'utf-8'
      );

      // The new header may be rendered as `Phase 02.1` or `Phase 2.1`
      // (normalizePhaseName pads to 2 digits today; that is pre-existing
      // behavior, not the subject of #3537). The critical assertion for
      // this verb is "padded form found the anchor and the insertion
      // happened" — full byte-parity is gated by an unrelated `Depends on:
      // Phase ${afterPhase}` echo bug that lies outside #3537's scope.
      assert.match(
        aRoadmap,
        /### Phase 0?2\.1: urgent extension/,
        'padded form must insert the new decimal phase header'
      );
      // Reference `tmpB` to ensure cleanup runs and keep it alive in the
      // closure — also a smoke-check that the un-padded sibling did not
      // crash mid-run.
      assert.ok(fs.existsSync(path.join(tmpB, '.planning', 'ROADMAP.md')));
    } finally {
      cleanup(tmpA);
      cleanup(tmpB);
    }
  });

  test('roadmap annotate-dependencies: padded 02.7 finds phase section', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-ann-'));
    try {
      const { roadmapPath } = setupFixture(tmp, {});
      const before = fs.readFileSync(roadmapPath, 'utf-8');

      const padded = run(
        ['roadmap', 'annotate-dependencies', '02.7'],
        tmp
      );
      assert.ok(
        padded.ok,
        `padded form must succeed, got code=${padded.code}, stderr=${padded.stderr}`
      );

      const after = fs.readFileSync(roadmapPath, 'utf-8');
      // The annotation may be a no-op if there's only one wave and no
      // cross-cutting truths, but the verb must have reached the phase
      // section. Confirm by running parity against un-padded form on a
      // separate fixture and asserting equality.
      const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3537-ann2-'));
      try {
        const { roadmapPath: rp2 } = setupFixture(tmp2, {});
        run(['roadmap', 'annotate-dependencies', '2.7'], tmp2);
        const unpadded = fs.readFileSync(rp2, 'utf-8');
        assert.equal(
          after,
          unpadded,
          'annotate-dependencies must produce identical output for padded and un-padded ids'
        );
        // And the verb must not have silently destroyed the file (sanity).
        assert.match(after, /### Phase 2\.7:/, 'phase header must survive');
        // Reference `before` to keep it from being dead-binding-flagged
        // and to assert the run did not corrupt the rest of the file.
        assert.ok(before.length > 0);
      } finally {
        cleanup(tmp2);
      }
    } finally {
      cleanup(tmp);
    }
  });

  test('roadmap update-plan-progress: control case — already wired in 1.42.1', () => {
    // This is the one site already using phaseMarkdownRegexSource. Including
    // it as a control proves the parity assertion is a meaningful signal
    // (this test should pass on main, while the others fail).
    const { aRoadmap, bRoadmap } = expectParity({
      fixtureOpts: {},
      verbWithPadded: (cwd) =>
        run(['roadmap', 'update-plan-progress', '02.7'], cwd),
      verbWithUnpadded: (cwd) =>
        run(['roadmap', 'update-plan-progress', '2.7'], cwd),
    });

    assert.equal(
      aRoadmap,
      bRoadmap,
      'control verb must already produce identical output (wired in 1.42.1)'
    );
    assert.match(
      aRoadmap,
      /- \[x\] \*\*Phase 2\.7:/,
      'control verb must flip checkbox under both invocations'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Regression: bug #2853 — roadmap.update-plan-progress deletes hand-written
// annotations after the plan count. The count-bump regex's trailing `[^\n]+`
// swallowed the whole line and the replacement wrote back only the regenerated
// count, truncating any human prose after it.
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2853-plan-progress-annotation-preservation", () => {
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { cleanup, runGsdToolsCaptured } = require('./helpers.cjs');

function run2853(args, cwd) {
  const r = runGsdToolsCaptured(args, cwd);
  if (r.exitCode === 0) {
    return { stdout: r.stdout, ok: true };
  }
  return {
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    ok: false, code: r.exitCode,
  };
}

/**
 * Build a phase-10 fixture with one plan + matching summary + verification
 * `passed`, so the phase is "complete" for update-plan-progress. The ROADMAP
 * `Plans` summary line is supplied verbatim so each test pins a specific shape.
 */
function setupFixture2853(tmpDir, plansSummaryLine, opts = {}) {
  const { incomplete = false, eol = '\n' } = opts;
  const planningDir = path.join(tmpDir, '.planning');
  const phaseDir = path.join(planningDir, 'phases', 'CK-10-test-phase');
  fs.mkdirSync(phaseDir, { recursive: true });

  fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ project_code: 'CK' }));
  fs.writeFileSync(
    path.join(planningDir, 'STATE.md'),
    `---\ncurrent_phase: 10\nstatus: executing\n---\n# State\n`
  );

  fs.writeFileSync(
    path.join(phaseDir, '10-01-PLAN.md'),
    `---\nphase: 10\nplan: 1\nwave: 1\n---\n# Plan 1\n`
  );
  fs.writeFileSync(
    path.join(phaseDir, '10-01-SUMMARY.md'),
    '---\nstatus: complete\n---\n# Summary\nDone.\n'
  );
  fs.writeFileSync(
    path.join(phaseDir, '10-VERIFICATION.md'),
    incomplete
      // #5118: an incomplete verdict is an in-set, non-passed status —
      // `pending` is outside the closed set and would be a hard error.
      ? '---\nstatus: gaps_found\n---\n# Verification\nGaps found.\n'
      : '---\nstatus: passed\nscore: "1/1"\n---\n# Verification\nPassed.\n'
  );

  const roadmap = [
    '# Roadmap',
    '',
    '## v1.0 Milestone',
    '',
    '- [ ] **Phase 10: Test Phase**',
    '',
    '## Progress',
    '',
    '| Phase | Plans | Status | Completed |',
    '|-------|-------|--------|-----------|',
    '| 10 Test Phase | 0/1 | Planned | - |',
    '',
    '### Phase 10: Test Phase',
    '',
    '**Goal:** reproduce',
    plansSummaryLine,
    '',
    'Plans:',
    '- [ ] 10-01-PLAN.md',
    '',
  ].join('\n') + '\n';

  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmap.replace(/\n/g, eol));

  return { planningDir, roadmapPath: path.join(planningDir, 'ROADMAP.md') };
}

describe('bug #2853: update-plan-progress preserves hand-written annotations', () => {
  test('row 1 — bold colon-outside form: annotation after count survives a complete bump', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r1-'));
    try {
      const annotation = '(11-16 are gap closure from VERIFICATION)';
      const { roadmapPath } = setupFixture2853(
        tmp,
        `**Plans**: 0/1 plans executed ${annotation}`
      );
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);

      const result = fs.readFileSync(roadmapPath, 'utf-8');
      const line = result.split(/\r?\n/).find((l) => l.includes('**Plans**'));
      assert.ok(line, 'Plans summary line must exist');
      assert.ok(
        line.includes(annotation),
        `annotation must survive; got: ${line}`
      );
      assert.match(line, /1\/1 plans complete/, 'count must still bump to complete');
    } finally {
      cleanup(tmp);
    }
  });

  test('row 2 — **Plans:** colon-inside-bold form: annotation survives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r2-'));
    try {
      const annotation = '(gap closure wave)';
      const { roadmapPath } = setupFixture2853(
        tmp,
        `**Plans:** 0/1 plans executed ${annotation}`
      );
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(line && line.includes(annotation), `annotation must survive; got: ${line}`);
    } finally {
      cleanup(tmp);
    }
  });

  test('row 3 — plain Plans: header form: annotation survives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r3-'));
    try {
      const annotation = '(see verification notes)';
      const { roadmapPath } = setupFixture2853(tmp, `Plans: 0/1 plans executed ${annotation}`);
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const result = fs.readFileSync(roadmapPath, 'utf-8');
      const line = result.split(/\r?\n/).find((l) => /^Plans:/.test(l));
      assert.ok(line && line.includes(annotation), `annotation must survive; got: ${line}`);
    } finally {
      cleanup(tmp);
    }
  });

  test('row 4 — no trailing text: count updates with no whitespace regression', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r4-'));
    try {
      const { roadmapPath } = setupFixture2853(tmp, '**Plans:** 0/1 plans executed');
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(line, 'Plans line must exist');
      // Exact line: count bumped, no stray trailing space or duplicated text.
      assert.equal(line, '**Plans:** 1/1 plans complete');
    } finally {
      cleanup(tmp);
    }
  });

  test('row 5 — bare template form `N plans` (no slash) still gets count inserted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r5-'));
    try {
      const { roadmapPath } = setupFixture2853(tmp, '**Plans:** 0 plans');
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(line, 'Plans line must exist');
      assert.match(line, /1\/1 plans complete/, 'bare form must still receive the canonical count');
    } finally {
      cleanup(tmp);
    }
  });

  test('row 6 — executed (non-complete) path: annotation survives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r6-'));
    try {
      const annotation = '(half-done, gap closure pending)';
      const { roadmapPath } = setupFixture2853(
        tmp,
        `**Plans:** 0/1 plans executed ${annotation}`,
        { incomplete: true }
      );
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(line, 'Plans line must exist');
      assert.ok(line.includes(annotation), `annotation must survive on executed path; got: ${line}`);
      assert.match(line, /1\/1 plans executed/, 'count must reflect executed (not complete) path');
    } finally {
      cleanup(tmp);
    }
  });

  test('row 7 — CRLF input: annotation text preserved (line-ending normalization is pre-existing)', () => {
    // The verb has always normalized ROADMAP.md line endings on its read-modify-write
    // (a pre-existing trait, not #2853's concern). What #2853 guarantees is that the
    // annotation TEXT survives the count bump on whatever line ending the verb emits.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r7-'));
    try {
      const annotation = '(CRLF note)';
      const { roadmapPath } = setupFixture2853(
        tmp,
        `**Plans:** 0/1 plans executed ${annotation}`,
        { eol: '\r\n' }
      );
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const result = fs.readFileSync(roadmapPath, 'utf-8');
      const plansLine = result.split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(plansLine, 'Plans summary line must exist');
      assert.ok(
        plansLine.includes(annotation),
        `annotation text must survive on a CRLF-origin file; got: ${plansLine}`
      );
      assert.match(plansLine, /1\/1 plans complete/, 'count must still bump');
    } finally {
      cleanup(tmp);
    }
  });

  test('row 8 — idempotent re-run does not drop annotation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r8-'));
    try {
      const annotation = '(idempotent check)';
      const { roadmapPath } = setupFixture2853(
        tmp,
        `**Plans:** 0/1 plans executed ${annotation}`
      );
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans:**'));
      assert.ok(line && line.includes(annotation), `annotation must survive a no-op re-run; got: ${line}`);
    } finally {
      cleanup(tmp);
    }
  });

  test('row 9 — fresh-template placeholder is replaced, not glued to the new count', () => {
    // The canonical template ships `**Plans**: [Number of plans, e.g., "3 plans" or "TBD"]`.
    // A count bump must NOT preserve that bracketed guidance verbatim glued after the
    // count (pre-#2853 produced a clean `N/N plans complete`). The count replaces the
    // placeholder because there is no real count token for $2 to anchor a trailing-text
    // preservation to.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2853-r9-'));
    try {
      const placeholder = '[Number of plans, e.g., "3 plans" or "TBD"]';
      const { roadmapPath } = setupFixture2853(tmp, `**Plans**: ${placeholder}`);
      run2853(['roadmap', 'update-plan-progress', '10'], tmp);
      const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
      assert.ok(line, 'Plans line must exist');
      assert.equal(
        line,
        '**Plans**: 1/1 plans complete',
        `placeholder must be replaced cleanly, not glued; got: ${line}`
      );
    } finally {
      cleanup(tmp);
    }
  });
});

// ────────────────────────────────────────────────────────────────────────
// Regression: bug #3584 — #2853 only preserved trailing text when a real
// count token preceded it. When no token was present (freeform prose, `TBD`,
// a wrapped sentence's first line, an empty value), the verb still dropped
// $3 and glued the computed count in its place — and since only the FIRST
// line of a wrapped sentence sits inside the match, this orphaned the
// continuation line. Fix inverts the default: the count is only ever
// inserted (a) over a real count token (#2853's arm, unchanged) or (b) over
// the fresh-template bracketed placeholder, detected positively. Everything
// else is left untouched.
// ────────────────────────────────────────────────────────────────────────
describe('bug #3584: update-plan-progress leaves non-count Plans text untouched', () => {
  test('case 1 — freeform prose with no count token is preserved verbatim', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c1-'));
    t.after(() => cleanup(tmp));
    const prose = 'This phase intentionally has no plan count yet.';
    const { roadmapPath } = setupFixture2853(tmp, `**Plans**: ${prose}`);
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must succeed; stderr: ${result.stderr}`);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, `**Plans**: ${prose}`, `freeform prose must survive verbatim; got: ${line}`);
  });

  test('case 2 — a sentence wrapping onto a second line never orphans the continuation', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c2-'));
    t.after(() => cleanup(tmp));
    const planningDir = path.join(tmp, '.planning');
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: This phase needs additional scoping before');
    const before = fs.readFileSync(roadmapPath, 'utf-8');
    const withContinuation = before.replace(
      '**Plans**: This phase needs additional scoping before\n',
      '**Plans**: This phase needs additional scoping before\nthe plan count can be finalized.\n'
    );
    fs.writeFileSync(roadmapPath, withContinuation);
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must succeed; stderr: ${result.stderr}`);
    const after = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(
      after.includes('**Plans**: This phase needs additional scoping before\nthe plan count can be finalized.'),
      `both wrapped lines must survive intact; got:\n${after}`
    );
    void planningDir;
  });

  test('case 3 — `TBD — <annotation>` survives with the annotation intact', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c3-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: TBD — awaiting scoping decision');
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: TBD — awaiting scoping decision', `TBD annotation must survive; got: ${line}`);
  });

  test('case 4 — the fresh-template bracketed placeholder is still replaced with the computed count', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c4-'));
    t.after(() => cleanup(tmp));
    // Exact shape shipped by gsd-core/templates/roadmap.md.
    const placeholder = '[Number of plans, e.g., "3 plans" or "TBD"]';
    const { roadmapPath } = setupFixture2853(tmp, `**Plans**: ${placeholder}`);
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: 1/1 plans complete', `placeholder must still be replaced; got: ${line}`);
  });

  test('case 5 — canonical token with no annotation is rewritten', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c5-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: 0/1 plans');
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: 1/1 plans complete', `token must be rewritten; got: ${line}`);
  });

  test('case 6 — canonical token WITH a hand-written annotation (#2853): token rewritten, annotation preserved', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c6-'));
    t.after(() => cleanup(tmp));
    const annotation = '(11-16 are gap closure from VERIFICATION)';
    const { roadmapPath } = setupFixture2853(tmp, `**Plans**: 0/1 plans executed ${annotation}`);
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, `**Plans**: 1/1 plans complete ${annotation}`, `#2853 arm must be unchanged; got: ${line}`);
  });

  test('case 7 — bare `N plans` form (no slash) is rewritten', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c7-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: 3 plans');
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: 1/1 plans complete', `bare form must be rewritten; got: ${line}`);
  });

  test('case 8a — CRLF variant, preserving arm: `\\r` neither stranded nor duplicated', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c8a-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: TBD — pending decision', { eol: '\r\n' });
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const after = fs.readFileSync(roadmapPath, 'utf-8');
    const plansIdx = after.indexOf('**Plans**');
    const nlIdx = after.indexOf('\n', plansIdx);
    const restOfLine = after.slice(plansIdx, nlIdx === -1 ? after.length : nlIdx);
    // Exactly the text plus at most a single trailing \r — never two, never none-when-expected.
    assert.ok(
      restOfLine === '**Plans**: TBD — pending decision' || restOfLine === '**Plans**: TBD — pending decision\r',
      `CRLF preserving arm must not strand/duplicate \\r; got: ${JSON.stringify(restOfLine)}`
    );
    assert.equal((restOfLine.match(/\r/g) || []).length <= 1, true, 'must not duplicate \\r');
  });

  test('case 8b — CRLF variant, rewriting arm: `\\r` neither stranded nor duplicated', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c8b-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: 0/1 plans', { eol: '\r\n' });
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const after = fs.readFileSync(roadmapPath, 'utf-8');
    const plansIdx = after.indexOf('**Plans**');
    const nlIdx = after.indexOf('\n', plansIdx);
    const restOfLine = after.slice(plansIdx, nlIdx === -1 ? after.length : nlIdx);
    assert.ok(
      restOfLine === '**Plans**: 1/1 plans complete' || restOfLine === '**Plans**: 1/1 plans complete\r',
      `CRLF rewriting arm must not strand/duplicate \\r; got: ${JSON.stringify(restOfLine)}`
    );
    assert.equal((restOfLine.match(/\r/g) || []).length <= 1, true, 'must not duplicate \\r');
  });

  test('case 9 — leaving the Plans line untouched does not turn the verb into a no-op', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c9-'));
    t.after(() => cleanup(tmp));
    const prose = 'Scoping still pending — do not touch.';
    const { roadmapPath } = setupFixture2853(tmp, `**Plans**: ${prose}`);
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must exit 0; stderr: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.updated, true, 'updated must be true even when the Plans line is left alone');
    assert.equal(parsed.plan_count, 1, 'plan_count must still be computed correctly');
    assert.equal(parsed.summary_count, 1, 'summary_count must still be computed correctly');
    assert.equal(parsed.complete, true, 'complete must still be computed correctly');

    const after = fs.readFileSync(roadmapPath, 'utf-8');
    // Plans line itself untouched.
    assert.ok(after.includes(`**Plans**: ${prose}`), 'Plans line must remain untouched');
    // Phase checkbox in the phase list must still flip.
    assert.match(after, /- \[x\] \*\*Phase 10: Test Phase\*\* \(completed \d{4}-\d{2}-\d{2}\)/, 'phase checkbox must still be checked');
    // Progress table Status/Completed cells must still update.
    assert.match(after, /\|\s*10 Test Phase\s*\|\s*0\/1\s*\|\s*Complete\s*\|\s*\d{4}-\d{2}-\d{2}\s*\|/, 'progress table row must still update');
    // Plan checklist row must still be checked.
    assert.match(after, /- \[x\] 10-01-PLAN\.md/, 'plan checklist row must still be checked');
  });

  test('case 10 — empty value after the label is left alone, no fabricated count', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c10-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**:');
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must succeed; stderr: ${result.stderr}`);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**:', `empty value must be left alone with no fabricated count; got: ${line}`);
  });

  // Finding A (adversarial review): a bracketed HUMAN annotation is
  // structurally identical to the bracketed template placeholder but carries
  // none of its wording — it must be preserved, not destroyed.
  test('case 11 — a bracketed human annotation is preserved verbatim, not mistaken for the template placeholder', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c11-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: [Deferred pending re-scope]');
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must succeed; stderr: ${result.stderr}`);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: [Deferred pending re-scope]', `human bracketed note must survive verbatim; got: ${line}`);
  });

  // The shorter template placeholder shape (gsd-core/templates/roadmap.md
  // lines 51/75/88) must still be replaced.
  test('case 12 — the short template placeholder `[Number of plans]` is still replaced', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c12-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: [Number of plans]');
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: 1/1 plans complete', `short placeholder must still be replaced; got: ${line}`);
  });

  // Finding B (adversarial review): the singular bare `N plan` form is the
  // tool's own documented one-plan-phase grammar (templates/roadmap.md:62)
  // and must be recognised as a real count token, not frozen forever.
  test('case 13 — bare singular `1 plan` form (no `s`) is rewritten to the computed count', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c13-'));
    t.after(() => cleanup(tmp));
    const { roadmapPath } = setupFixture2853(tmp, '**Plans**: 1 plan');
    const result = run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    assert.ok(result.ok, `run must succeed; stderr: ${result.stderr}`);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, '**Plans**: 1/1 plans complete', `singular token must be rewritten; got: ${line}`);
  });

  test('case 14 — bare singular `1 plan` WITH a hand-written annotation: token rewritten, annotation preserved', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3584-c14-'));
    t.after(() => cleanup(tmp));
    const annotation = '(scope confirmed small)';
    const { roadmapPath } = setupFixture2853(tmp, `**Plans**: 1 plan ${annotation}`);
    run2853(['roadmap', 'update-plan-progress', '10'], tmp);
    const line = fs.readFileSync(roadmapPath, 'utf-8').split(/\r?\n/).find((l) => l.includes('**Plans**'));
    assert.equal(line, `**Plans**: 1/1 plans complete ${annotation}`, `singular token must be rewritten with annotation preserved; got: ${line}`);
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2268-parallel-discuss.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2268-parallel-discuss (consolidation epic #1969 B2 #1971)", () => {
/**
 * Regression test for bug #2268
 *
 * cmdInitProgress used a sliding-window pattern that set is_next_to_discuss
 * only on the FIRST undiscussed phase. Multiple independent undiscussed phases
 * could not be discussed in parallel — the manager only ever recommended one
 * discuss action at a time.
 *
 * Fix: mark ALL undiscussed phases as is_next_to_discuss = true so the user
 * can pick any of them.
 */

'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

function writeRoadmap(tmpDir, phases) {
  const sections = phases.map(p => {
    let section = `### Phase ${p.number}: ${p.name}\n\n**Goal:** Do the thing\n`;
    return section;
  }).join('\n');
  const checklist = phases.map(p => {
    const mark = p.complete ? 'x' : ' ';
    return `- [${mark}] **Phase ${p.number}: ${p.name}**`;
  }).join('\n');
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'),
    `# Roadmap\n\n## Progress\n\n${checklist}\n\n${sections}`
  );
}

function writeState(tmpDir) {
  fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nstatus: active\n---\n# State\n');
}

let tmpDir;

describe('bug #2268: parallel discuss — all undiscussed phases marked is_next_to_discuss', () => {
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('two undiscussed phases: both marked is_next_to_discuss', () => {
    writeState(tmpDir);
    writeRoadmap(tmpDir, [
      { number: '1', name: 'Foundation' },
      { number: '2', name: 'Cloud Deployment' },
    ]);

    const result = runGsdTools('init manager', tmpDir);
    const output = JSON.parse(result.output);

    assert.strictEqual(output.phases[0].is_next_to_discuss, true, 'phase 1 should be discussable');
    assert.strictEqual(output.phases[1].is_next_to_discuss, true, 'phase 2 should also be discussable');
  });

  test('two undiscussed phases: both get discuss recommendations', () => {
    writeState(tmpDir);
    writeRoadmap(tmpDir, [
      { number: '1', name: 'Foundation' },
      { number: '2', name: 'Cloud Deployment' },
    ]);

    const result = runGsdTools('init manager', tmpDir);
    const output = JSON.parse(result.output);

    const discussActions = output.recommended_actions.filter(a => a.action === 'discuss');
    assert.strictEqual(discussActions.length, 2, 'should recommend discuss for both undiscussed phases');

    const phases = discussActions.map(a => a.phase).sort();
    assert.deepStrictEqual(phases, ['1', '2']);
  });

  test('five undiscussed phases: all five marked is_next_to_discuss', () => {
    writeState(tmpDir);
    writeRoadmap(tmpDir, [
      { number: '1', name: 'Alpha' },
      { number: '2', name: 'Beta' },
      { number: '3', name: 'Gamma' },
      { number: '4', name: 'Delta' },
      { number: '5', name: 'Epsilon' },
    ]);

    const result = runGsdTools('init manager', tmpDir);
    const output = JSON.parse(result.output);

    for (const phase of output.phases) {
      assert.strictEqual(phase.is_next_to_discuss, true, `phase ${phase.number} should be discussable`);
    }
  });

  test('discussed phase stays false; undiscussed sibling is true', () => {
    writeState(tmpDir);
    writeRoadmap(tmpDir, [
      { number: '1', name: 'Foundation' },
      { number: '2', name: 'API Layer' },
    ]);
    // scaffold CONTEXT.md to mark phase 1 as discussed
    const dir = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '01-CONTEXT.md'), '# Context');

    const result = runGsdTools('init manager', tmpDir);
    const output = JSON.parse(result.output);

    assert.strictEqual(output.phases[0].is_next_to_discuss, false, 'discussed phase must not be is_next_to_discuss');
    assert.strictEqual(output.phases[1].is_next_to_discuss, true, 'undiscussed sibling must be is_next_to_discuss');
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/4-phase-complete-cjs-regression.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:4-phase-complete-cjs-regression (consolidation epic #1969 B3 #1972)", () => {
'use strict';

/**
 * Regression test for issue #4 (open-gsd/gsd-core):
 *   bin/lib/phase.cjs cmdPhaseComplete — non-idempotent and unclamped.
 *
 * Root cause (pre-fix):
 *   cmdPhaseComplete blindly increments "Completed Phases" by 1 on every call
 *   (parseInt(completedRaw, 10) + 1) and recomputes Progress without a clamp.
 *   Double-calling yields Completed Phases +2 (not +1), and Progress can exceed 100%.
 *
 * Fix: derive completed_phases from ROADMAP Complete-row count (idempotent) and
 *   clamp percent to 100. This mirrors the SDK fix in phase-lifecycle.ts
 *   (commit deriving from ROADMAP, referenced as "PR #3520" in issue #4).
 *
 * Note on test structure: phase-command-router.cjs delegates to the SDK when
 *   the SDK dist is present, so the CJS path is exercised by calling
 *   cmdPhaseComplete directly (bypassing the router), which is the actual
 *   function containing the bug.
 *
 * References:
 *   - ADR-3524 (docs/adr/3524-cjs-sdk-hard-seam.md) — architectural foundation
 *   - /tmp/adr-3524-review-findings.md — architectural justification
 *   - Issue #4 (open-gsd/gsd-core)
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { cleanup, runGsdTools } = require('./helpers.cjs');

// ── Load cmdPhaseComplete directly from phase.cjs (bypass the SDK router) ────
// phase-command-router.cjs delegates to SDK when available; we must test the
// CJS implementation directly since that is where the bug lives.
const phaseModule = require('../gsd-core/bin/lib/phase.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { splitTableRow } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { cmdPhaseComplete } = phaseModule;

function writePassedVerificationFile(phaseDir, phase = '01') {
  fs.writeFileSync(path.join(phaseDir, `${phase}-VERIFICATION.md`), [
    '---',
    'status: passed',
    '---',
    '',
    '# Verification',
    '',
  ].join('\n'));
}

// ── Fixture builder ──────────────────────────────────────────────────────────

/**
 * Creates a minimal fixture project with:
 *   - ROADMAP.md with a 4-column progress table (Phase | Plans | Status | Completed)
 *   - REQUIREMENTS.md with a phase-scoped REQ-ID and Traceability row
 *   - STATE.md with Completed Phases: 0 and Total Phases: 2 (Progress 0%)
 *   - Phase 01 directory with one plan+summary (to satisfy phase complete guard)
 *   - Phase 02 directory (next phase)
 */
function createFixture(prefix = 'gsd-4-regression-', phase01DirName = '01-foundation') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const planningDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planningDir, 'phases');
  fs.mkdirSync(phasesDir, { recursive: true });

  // ROADMAP.md: Phase 01 not yet complete, Phase 02 not started
  // 4-column progress table: Phase | Plans Complete | Status | Completed
  const roadmap = [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Foundation',
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Requirements:** REQ-1',
    '**Plans:** 1 plans',
    '',
    '### Phase 02: API',
    '**Goal:** Build the API',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |',
    '| 02. API | 0/1 | Not started | - |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'ROADMAP.md'), roadmap);

  const requirements = [
    '# Requirements',
    '',
    '## Functional Requirements',
    '',
    '- [ ] **REQ-1** Foundation must be complete.',
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    '| REQ-1 | Phase 01 | Pending |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'REQUIREMENTS.md'), requirements);

  // STATE.md: Completed Phases: 0, Total Phases: 2, Progress: 0%
  // Uses body-field format (bold **Field:** value) so the CJS handler's
  // stateExtractField/stateReplaceField path is exercised.
  const state = [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Current Plan:** 01-01',
    '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planningDir, 'STATE.md'), state);

  // Phase 01 directory with a PLAN and SUMMARY so phase complete guard passes
  const phase01Dir = path.join(phasesDir, phase01DirName);
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');
  writePassedVerificationFile(phase01Dir);

  // Phase 02 directory (needed for "next phase" detection)
  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  return tmpDir;
}

function readStateMd(tmpDir) {
  return fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
}

function roadmapCompletionSnapshot(roadmapContent) {
  const snapshot = {
    phaseCheckboxes: [],
    progressRows: [],
  };

  for (const line of roadmapContent.split(/\r?\n/)) {
    let match = line.match(/^- \[([ x])\] Phase ([^:]+): (.*)$/);
    if (match) {
      snapshot.phaseCheckboxes.push({
        checked: match[1] === 'x',
        phase: match[2].trim(),
        title: match[3].replace(/\s+\(completed [^)]+\)$/, '').trim(),
      });
      continue;
    }

    if (line.trim().startsWith('|')) {
      const cells = splitTableRow(line);
      const phaseTitleMatch = cells.length === 4
        && /^(\d+[A-Z]?(?:\.\d+)*)\.?\s*(.*)$/i.exec((cells[0] || '').trim());
      if (phaseTitleMatch) {
        snapshot.progressRows.push({
          phase: phaseTitleMatch[1].trim(),
          title: phaseTitleMatch[2].trim(),
          plans: cells[1].trim(),
          status: cells[2].trim(),
          completed: cells[3].trim(),
        });
      }
    }
  }

  return snapshot;
}

function extractField(stateContent, fieldName) {
  const escaped = escapeRegex(fieldName);
  const boldMatch = stateContent.match(new RegExp(`\\*\\*${escaped}:\\*\\*[ \\t]*(.+)`, 'i'));
  if (boldMatch) return boldMatch[1].trim();
  const plainMatch = stateContent.match(new RegExp(`^${escaped}:[ \\t]*(.+)`, 'im'));
  return plainMatch ? plainMatch[1].trim() : null;
}

function extractFrontmatterField(stateContent, fieldName) {
  // Extract from YAML frontmatter block
  const fmMatch = stateContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const fm = fmMatch[1];
  // Handle both scalar and nested (progress.completed_phases)
  const parts = fieldName.split('.');
  if (parts.length === 1) {
    const m = fm.match(new RegExp(`^${parts[0]}:\\s*(.+)`, 'm'));
    return m ? m[1].trim() : null;
  }
  // Nested: e.g. "progress.completed_phases"
  const sectionMatch = fm.match(new RegExp(`^${parts[0]}:\\s*\\n([\\s\\S]*?)(?=\\n[a-z]|$)`, 'm'));
  if (!sectionMatch) return null;
  const sectionContent = sectionMatch[1];
  const fieldMatch = sectionContent.match(new RegExp(`^\\s+${parts[1]}:\\s*(.+)`, 'm'));
  return fieldMatch ? fieldMatch[1].trim() : null;
}

// Capture stdout from `gsd-tools phase complete <N>` via a REAL subprocess.
//
// #3057: this used to call cmdPhaseComplete(...) IN-PROCESS and capture its
// stdout by monkeypatching fs.writeSync (io.cts's output() writes via
// writeAllSync -> fs.writeSync(1, ...), not process.stdout.write — bug #1008's
// non-blocking-pipe fix). That interception shares the exact seam the remote
// matrix's own event-stream capture depends on: when the runner's stdout is
// redirected to a file (the common case for a captured CI child),
// `process.stdout.write` itself resolves through that SAME public
// `fs.writeSync`, so any write racing the patched window — including the
// runner's own test:pass/test:fail events — could be silently swallowed into
// `chunks` or dropped instead of reaching the real fd. Two attempts to make
// that interception safe (manual save/restore, then `t.mock.method`) both
// still left this file reporting zero test:pass/test:fail events on the
// remote matrix. The fix is to stop intercepting fd 1 altogether: run the
// real CLI in a real subprocess, exactly like every other test in this file
// already does via `runGsdTools`, so the OS owns stdout capture and the
// runner's own event stream is never at risk.
//
// The phase family router (phase-command-router.cjs) calls
// `phase.cmdPhaseComplete(cwd, phaseNum, raw)` directly for `phase complete`
// — no SDK delegation on this path — so this reaches the exact same CJS
// function the old in-process call did.
//
// A handful of call sites depend on state a subprocess cannot see (a mock
// installed in THIS process, or the parent's own fs.writeFileSync mock for
// the rollback-failure tests below); those call sites do not use this
// helper — see the inline notes at each one.
function capturePhaseComplete(t, cwd, phaseNum) {
  const result = runGsdTools(['phase', 'complete', String(phaseNum)], cwd);
  if (!result.success) {
    // Surface exitCode/error verbatim so a real failure never presents as a
    // downstream `JSON.parse('')` error, and so assert.throws() callers keep
    // matching against the real stderr text (e.g. "verification is
    // incomplete...").
    throw new Error(
      result.error || `cmdPhaseComplete failed (exitCode=${result.exitCode})`,
    );
  }
  return result.output;
}

// ── T1: Double invocation must NOT double-increment Completed Phases ─────────

describe('issue #4 (CJS): cmdPhaseComplete — idempotency (blind-increment bug)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createFixture();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('T1: double invocation does NOT double-increment Completed Phases in STATE.md body', (t) => {
    // First call — legitimate completion
    capturePhaseComplete(t, tmpDir, '1');

    const stateAfter1 = readStateMd(tmpDir);
    const completedAfter1Body = extractField(stateAfter1, 'Completed Phases');
    const completedAfter1Fm = extractFrontmatterField(stateAfter1, 'progress.completed_phases');
    // After first call: Completed Phases in the body should be 1
    // (derived from ROADMAP: 1 Complete row after marking phase 01 complete)
    // OR the YAML frontmatter completed_phases should be 1
    const completedAfter1 = completedAfter1Body || completedAfter1Fm;
    assert.equal(
      completedAfter1,
      '1',
      `After first call: completed_phases should be 1.\n` +
      `Body field: ${completedAfter1Body}, FM field: ${completedAfter1Fm}\n\n` +
      `STATE:\n${stateAfter1}`,
    );

    // Second call on the same phase — must be idempotent
    capturePhaseComplete(t, tmpDir, '1');

    const stateAfter2 = readStateMd(tmpDir);
    const completedAfter2Body = extractField(stateAfter2, 'Completed Phases');
    const completedAfter2Fm = extractFrontmatterField(stateAfter2, 'progress.completed_phases');
    const completedAfter2 = completedAfter2Body || completedAfter2Fm;

    // Pre-fix: completedAfter2 would be "2" (blind increment: 1+1=2)
    // Post-fix: must remain "1" (derived from ROADMAP)
    assert.equal(
      completedAfter2,
      '1',
      `T1 FAILED: Completed Phases was double-incremented.\n` +
      `After first call: ${completedAfter1}, after second call: ${completedAfter2}.\n` +
      `This is the #4 non-idempotency bug — blind parseInt+1 instead of deriving from ROADMAP.\n\n` +
      `STATE after second call (body: ${completedAfter2Body}, fm: ${completedAfter2Fm}):\n${stateAfter2}`,
    );
  });

  test('rolls back ROADMAP when STATE write fails during phase completion', (t) => {
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const reqPath = path.join(tmpDir, '.planning', 'REQUIREMENTS.md');
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const originalRoadmap = fs.readFileSync(roadmapPath, 'utf8');
    const originalReq = fs.readFileSync(reqPath, 'utf8');
    const originalState = fs.readFileSync(statePath, 'utf8');
    const originalWriteFileSync = fs.writeFileSync;

    const pathOf = installFdPathResolver(t);
    t.mock.method(fs, 'writeFileSync', function injectedStateWriteFailure(target, ...args) {
      const targetPath = pathOf(target);
      const isStatePublish = isWriteTargetOrTemp(targetPath, statePath);
      if (isStatePublish) {
        const err = new Error('injected STATE.md write failure');
        err.code = 'EIO';
        throw err;
      }
      return originalWriteFileSync.call(this, target, ...args);
    });

    // Calls cmdPhaseComplete directly (bypassing capturePhaseComplete's
    // subprocess helper): this test's fault is a `t.mock.method(fs,
    // 'writeFileSync', ...)` installed in THIS process, which a subprocess
    // cannot see. No stdout capture is needed here — only the thrown
    // exception and the resulting on-disk file state — so calling the CJS
    // function directly does not touch fd 1 and does not reinstate the
    // fs.writeSync interception this file removed.
    assert.throws(
      () => cmdPhaseComplete(stubProjectContext(tmpDir), '1', false),
      /injected STATE\.md write failure/,
    );

    const roadmapAfter = fs.readFileSync(roadmapPath, 'utf8');
    const reqAfter = fs.readFileSync(reqPath, 'utf8');
    const stateAfter = fs.readFileSync(statePath, 'utf8');

    assert.deepEqual(
      roadmapCompletionSnapshot(roadmapAfter),
      roadmapCompletionSnapshot(originalRoadmap),
      'ROADMAP.md should roll back to its original completion state',
    );
    assert.equal(reqAfter, originalReq, 'REQUIREMENTS.md should roll back when STATE.md write fails');
    assert.equal(stateAfter, originalState, 'STATE.md should remain unchanged after injected write failure');
  });

  test('rolls back ROADMAP when REQUIREMENTS write fails during phase completion', (t) => {
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const reqPath = path.join(tmpDir, '.planning', 'REQUIREMENTS.md');
    const originalRoadmap = fs.readFileSync(roadmapPath, 'utf8');
    const originalReq = fs.readFileSync(reqPath, 'utf8');
    const originalWriteFileSync = fs.writeFileSync;

    const pathOf = installFdPathResolver(t);
    t.mock.method(fs, 'writeFileSync', function injectedRequirementsWriteFailure(target, ...args) {
      const targetPath = pathOf(target);
      if (isWriteTargetOrTemp(targetPath, reqPath)) {
        const err = new Error('injected REQUIREMENTS.md write failure');
        err.code = 'EIO';
        throw err;
      }
      return originalWriteFileSync.call(this, target, ...args);
    });

    // See the parent-process-mock note in the STATE.md-write-fails test
    // above: this must call cmdPhaseComplete directly, not via
    // capturePhaseComplete's subprocess helper.
    assert.throws(
      () => cmdPhaseComplete(stubProjectContext(tmpDir), '1', false),
      /injected REQUIREMENTS\.md write failure/,
    );

    assert.deepEqual(
      roadmapCompletionSnapshot(fs.readFileSync(roadmapPath, 'utf8')),
      roadmapCompletionSnapshot(originalRoadmap),
      'ROADMAP.md should roll back when the REQUIREMENTS write fails',
    );
    assert.equal(fs.readFileSync(reqPath, 'utf8'), originalReq, 'REQUIREMENTS.md should be unchanged');
  });

  test('reports rollback failure when restoring an earlier planning file fails', (t) => {
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const reqPath = path.join(tmpDir, '.planning', 'REQUIREMENTS.md');
    const originalWriteFileSync = fs.writeFileSync;
    let requirementsWriteFailed = false;

    const pathOf = installFdPathResolver(t);
    t.mock.method(fs, 'writeFileSync', function injectedRollbackFailure(target, ...args) {
      const targetPath = pathOf(target);
      if (isWriteTargetOrTemp(targetPath, reqPath)) {
        requirementsWriteFailed = true;
        const err = new Error('injected REQUIREMENTS.md write failure');
        err.code = 'EIO';
        throw err;
      }
      if (requirementsWriteFailed && isWriteTargetOrTemp(targetPath, roadmapPath)) {
        const err = new Error('injected ROADMAP.md rollback failure');
        err.code = 'EIO';
        throw err;
      }
      return originalWriteFileSync.call(this, target, ...args);
    });

    // See the parent-process-mock note in the STATE.md-write-fails test
    // above: this must call cmdPhaseComplete directly, not via
    // capturePhaseComplete's subprocess helper.
    assert.throws(
      () => cmdPhaseComplete(stubProjectContext(tmpDir), '1', false),
      /injected REQUIREMENTS\.md write failure[\s\S]*WARNING: rollback failed while restoring[\s\S]*injected ROADMAP\.md rollback failure/,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3057 B3: cmdPhaseComplete surfaces an indeterminate staleness check
//
// readVerificationStatus's internal staleness check can itself fail (fs /
// scanPhasePlans / clock error). Pre-#3057 B3, that failure was silently
// identical to a completed check that genuinely found nothing stale — the
// SAME fail-open shape as #3050. B3 flags this on the result
// (`staleCheckIndeterminate`); this test proves phase.cts actually SURFACES
// that flag (into `warnings[]`, the same advisory channel the UAT/VERIFICATION
// pre-scan above already uses) rather than dropping it on the floor.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3057 B3: cmdPhaseComplete — verification staleness-check indeterminate is surfaced', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createFixture('gsd-3057-b3-phase-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('a completed staleness check that finds nothing stale does NOT add an indeterminate warning', (t) => {
    const output = JSON.parse(capturePhaseComplete(t, tmpDir, '1'));

    assert.strictEqual(output.completed_phase, '1');
    assert.strictEqual(
      output.verification_stale_check_indeterminate,
      false,
      `must not report an indeterminate check when the staleness check ran to completion; got ${JSON.stringify(output.warnings)}`,
    );
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// #3511: cmdPhaseComplete — UAT/VERIFICATION advisory pre-scan is phase-scoped
//
// A cross-phase, stray, or ad-hoc file sitting in this phase's directory must
// not name an advisory warning against this phase — and this phase's own
// UAT/VERIFICATION files must keep warning exactly as before (non-stray case
// unchanged). Covers BOTH loops scoped by #3511 (the UAT loop and the
// VERIFICATION loop).
// ─────────────────────────────────────────────────────────────────────────────

describe('#3511: cmdPhaseComplete — advisory pre-scan warnings are phase-scoped', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createFixture();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('a cross-phase stray UAT/VERIFICATION file does not contribute a warning; this phase\'s own files still do', (t) => {
    const phase01Dir = path.join(tmpDir, '.planning', 'phases', '01-foundation');

    // This phase's own UAT file — must still produce its usual warning.
    fs.writeFileSync(path.join(phase01Dir, '01-UAT.md'), [
      '---', 'status: partial', '---', '',
      '### 1. Test A', 'expected: A', 'result: pending', '',
    ].join('\n'));

    // Cross-phase strays sitting in phase 01's directory — token "02", not
    // "01" — must NOT contribute a warning to phase 01's completion.
    fs.writeFileSync(path.join(phase01Dir, '02-UAT.md'), [
      '---', 'status: partial', '---', '',
      '### 1. Test B', 'expected: B', 'result: blocked', '',
    ].join('\n'));
    fs.writeFileSync(path.join(phase01Dir, '02-VERIFICATION.md'), [
      '---', 'status: human_needed', '---', '',
      '# Verification', '',
    ].join('\n'));

    const output = JSON.parse(capturePhaseComplete(t, tmpDir, '1'));

    assert.strictEqual(output.completed_phase, '1');
    assert.ok(
      output.warnings.some((w) => w.includes('01-UAT.md') && w.includes('has pending tests')),
      `own UAT file must still warn; got: ${JSON.stringify(output.warnings)}`,
    );
    assert.ok(
      !output.warnings.some((w) => w.includes('02-UAT.md')),
      `stray UAT file must not contribute a warning; got: ${JSON.stringify(output.warnings)}`,
    );
    assert.ok(
      !output.warnings.some((w) => w.includes('02-VERIFICATION.md') || /needs human verification/.test(w)),
      `stray VERIFICATION file must not contribute a warning; got: ${JSON.stringify(output.warnings)}`,
    );
  });

  test('#3511 follow-up: own UAT file still warns from a NON-canonical dir shape "1-unpadded" (over-exclusion check)', (t) => {
    const unpaddedTmpDir = createFixture('gsd-4-regression-unpadded-', '1-unpadded');
    try {
      const phaseDir = path.join(unpaddedTmpDir, '.planning', 'phases', '1-unpadded');
      // "1-unpadded" tokenizes to literal "1"; scaffold writes the PADDED
      // "01-…" form. A literal token compare excluded the phase's own file.
      fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), [
        '---', 'status: partial', '---', '',
        '### 1. Test A', 'expected: A', 'result: pending', '',
      ].join('\n'));

      const output = JSON.parse(capturePhaseComplete(t, unpaddedTmpDir, '1'));

      assert.ok(
        output.warnings.some((w) => w.includes('01-UAT.md') && w.includes('has pending tests')),
        `own UAT file in an unpadded-dir phase must still warn; got: ${JSON.stringify(output.warnings)}`,
      );
    } finally {
      cleanup(unpaddedTmpDir);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Regressions: phase complete preserves completion date (#1161)
// Tests drive the REAL handler (cmdPhaseComplete) via the CLI entry point
// `runGsdTools('phase complete <N>')` so the fix in phase.cts is exercised
// end-to-end rather than hitting the roadmap.cjs helper in isolation.
// ─────────────────────────────────────────────────────────────────────────────

/** Extract the Completed cell from the progress table row for a given phase number.
 * The Completed column is always the LAST cell, regardless of whether the table is
 * 4-col (Phase | Plans | Status | Completed) or 5-col (Phase | Milestone | Plans | Status | Completed).
 */
function extractCompletedCell(roadmapContent, phaseNum) {
  // Find the progress table row whose first cell starts with the phase number.
  for (const line of roadmapContent.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = splitTableRow(line);
    if (cells.length > 0 && cells[0].startsWith(String(phaseNum))) {
      return cells[cells.length - 1].trim();
    }
  }
  return null;
}

/**
 * Build a minimal 4-col ROADMAP project fixture whose Phase 01 row already has
 * the Completed cell set to `existingDate` and Status `Complete`.
 * The phase directory has plan+summary so `phase complete 1` can run.
 *
 * @param {string} existingDate  - value in the Completed cell ('2026-01-01', '-', '   ', etc.)
 * @param {boolean} [alreadyComplete] - if true the checkbox is already checked and status Complete
 */
function create4ColFixture(existingDate, alreadyComplete = true) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1161-4col-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  fs.mkdirSync(phasesDir, { recursive: true });

  const checkbox = alreadyComplete ? '[x]' : '[ ]';
  const checkboxSuffix = alreadyComplete ? ' (completed 2026-01-01)' : '';
  const status = alreadyComplete ? 'Complete    ' : 'Not started';

  const roadmap = [
    '# Roadmap',
    '',
    `- ${checkbox} Phase 01: Foundation${checkboxSuffix}`,
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Plans:** 1/1 plans complete',
    '',
    '### Phase 02: API',
    '**Goal:** Build the API',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    `| 01. Foundation | 1/1 | ${status} | ${existingDate} |`,
    '| 02. API | 0/1 | Not started | - |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), roadmap);

  const state = [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Current Plan:** 01-01',
    '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planDir, 'STATE.md'), state);

  const phase01Dir = path.join(phasesDir, '01-foundation');
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');
  writePassedVerificationFile(phase01Dir);

  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  return tmpDir;
}

/**
 * Build a minimal 5-col ROADMAP project fixture (Phase | Milestone | Plans | Status | Completed).
 * Phase 01 row already has Completed cell set to `existingDate`.
 */
function create5ColFixture(existingDate, alreadyComplete = true) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1161-5col-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  fs.mkdirSync(phasesDir, { recursive: true });

  const checkbox = alreadyComplete ? '[x]' : '[ ]';
  const checkboxSuffix = alreadyComplete ? ' (completed 2026-01-01)' : '';
  const status = alreadyComplete ? 'Complete    ' : 'Not started';

  const roadmap = [
    '# Roadmap',
    '',
    `- ${checkbox} Phase 01: Foundation${checkboxSuffix}`,
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Plans:** 1/1 plans complete',
    '',
    '### Phase 02: API',
    '**Goal:** Build the API',
    '',
    '## Progress',
    '',
    '| Phase | Milestone | Plans | Status | Completed |',
    '|-------|-----------|-------|--------|-----------|',
    `| 01. Foundation | v1.0 | 1/1 | ${status} | ${existingDate} |`,
    '| 02. API | v1.0 | 0/1 | Not started | - |',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), roadmap);

  const state = [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Current Plan:** 01-01',
    '**Last Activity:** 2025-01-01',
    '**Last Activity Description:** Working on phase 1',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(planDir, 'STATE.md'), state);

  const phase01Dir = path.join(phasesDir, '01-foundation');
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');
  writePassedVerificationFile(phase01Dir);

  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  return tmpDir;
}

// Fixed historical instant — will never collide with a real today() in CI.
const PINNED_MS_1161 = Date.parse('2021-03-22T10:00:00.000Z');
const PINNED_DATE_1161 = '2021-03-22';
// Env passed to runGsdTools to pin the clock in the subprocess SUT.
const PINNED_CLOCK_ENV = {
  GSD_TEST_MODE: '1',
  GSD_NOW_MS: String(PINNED_MS_1161),
};

describe('regressions: phase complete preserves completion date (#1161)', () => {
  let tmpDir;

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── (a) 4-col: already Complete with a date — repeat phase complete must NOT overwrite ──

  test('#1161 (a): 4-col ROADMAP — repeat `phase complete 1` preserves existing Completed date', () => {
    // Arrange: Row is already Complete with '2026-01-01'.
    tmpDir = create4ColFixture('2026-01-01', true);
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    // Act: run `phase complete 1` via the real CLI handler, clock pinned to PINNED_DATE.
    const result = runGsdTools('phase complete 1', tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);

    // Assert: Completed cell must still be '2026-01-01', NOT the pinned '2021-03-22'.
    const after = fs.readFileSync(roadmapPath, 'utf8');
    const completedCell = extractCompletedCell(after, '01');
    assert.strictEqual(
      completedCell,
      '2026-01-01',
      `#1161 (a) FAILED: repeat phase complete on 4-col table overwrote the existing date.\n` +
      `Expected '2026-01-01', got '${completedCell}'.\n` +
      `Pinned clock was '${PINNED_DATE_1161}' — if that appears the date was overwritten.\n\n` +
      `ROADMAP after:\n${after}`,
    );
  });

  // ── (b) 5-col: already Complete with a date — repeat phase complete must NOT overwrite ──

  test('#1161 (b): 5-col ROADMAP — repeat `phase complete 1` preserves existing Completed date', () => {
    // Arrange: 5-col table row is already Complete with '2026-01-01'.
    tmpDir = create5ColFixture('2026-01-01', true);
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    // Act: run `phase complete 1` via the real CLI handler, clock pinned to PINNED_DATE.
    const result = runGsdTools('phase complete 1', tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);

    // Assert: Completed cell must still be '2026-01-01', NOT the pinned '2021-03-22'.
    const after = fs.readFileSync(roadmapPath, 'utf8');
    const completedCell5 = extractCompletedCell(after, '01');
    assert.strictEqual(
      completedCell5,
      '2026-01-01',
      `#1161 (b) FAILED: repeat phase complete on 5-col table overwrote the existing date.\n` +
      `Expected '2026-01-01', got '${completedCell5}'.\n` +
      `Pinned clock was '${PINNED_DATE_1161}' — if that appears the date was overwritten.\n\n` +
      `ROADMAP after:\n${after}`,
    );
  });

  // ── (c) First-time completion (placeholder '-') must stamp the pinned date ──

  test('#1161 (c): 4-col ROADMAP — first `phase complete 1` (placeholder date) stamps pinned date', () => {
    // Arrange: Row has '-' as Completed cell and is Not started (never completed).
    tmpDir = create4ColFixture('-', false);
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    // Act: first-time phase complete.
    const result = runGsdTools('phase complete 1', tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);

    // Assert: Completed cell is now the pinned date.
    const after = fs.readFileSync(roadmapPath, 'utf8');
    const completedCell = extractCompletedCell(after, '01');
    assert.strictEqual(
      completedCell,
      PINNED_DATE_1161,
      `#1161 (c) FAILED: first-time completion should stamp '${PINNED_DATE_1161}', got '${completedCell}'.\n\n` +
      `ROADMAP after:\n${after}`,
    );
  });

  // ── (d) Whitespace-only Completed cell is treated as empty and gets stamped ──

  test('#1161 (d): 4-col ROADMAP — whitespace-only Completed cell treated as empty, gets stamped', () => {
    // Arrange: Row has '   ' (spaces) as Completed cell.
    tmpDir = create4ColFixture('   ', false);
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    // Act: first-time phase complete.
    const result = runGsdTools('phase complete 1', tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);

    // Assert: Completed cell is now the pinned date (whitespace was treated as empty).
    const after = fs.readFileSync(roadmapPath, 'utf8');
    const completedCell = extractCompletedCell(after, '01');
    assert.strictEqual(
      completedCell,
      PINNED_DATE_1161,
      `#1161 (d) FAILED: whitespace-only Completed cell should be stamped '${PINNED_DATE_1161}', got '${completedCell}'.\n\n` +
      `ROADMAP after:\n${after}`,
    );
  });

  // ── (e) Non-date garbage in Completed cell is self-healed and gets re-stamped ──

  test('#1161 (e): 5-col ROADMAP — non-date garbage Completed cell is self-healed and re-stamped', () => {
    // Arrange: 5-col row is already Complete but the Completed cell contains 'TBD'
    // (a non-date garbage value that the old guard would have preserved).
    tmpDir = create5ColFixture('TBD', true);
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');

    // Act: run `phase complete 1` via the real CLI handler, clock pinned to PINNED_DATE.
    const result = runGsdTools('phase complete 1', tmpDir, PINNED_CLOCK_ENV);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);

    // Assert: garbage 'TBD' must be replaced with the pinned date (self-heal).
    // Pre-Fix 2: the old guard (existingDate && existingDate !== '-') would preserve 'TBD'.
    // Post-Fix 2: the date-shape guard (/^\d{4}-\d{2}-\d{2}$/) rejects 'TBD' → re-stamps.
    const after = fs.readFileSync(roadmapPath, 'utf8');
    const completedCell = extractCompletedCell(after, '01');
    assert.strictEqual(
      completedCell,
      PINNED_DATE_1161,
      `#1161 (e) FAILED: non-date garbage 'TBD' in Completed cell should be self-healed to '${PINNED_DATE_1161}', got '${completedCell}'.\n` +
      `Old guard (non-empty && !== '-') would preserve 'TBD'. New guard must require a date shape.\n\n` +
      `ROADMAP after:\n${after}`,
    );
  });
});

// ── T2: Progress percent must never exceed 100% ──────────────────────────────

describe('issue #4 (CJS): cmdPhaseComplete — progress percent clamp', () => {
  let tmpDir;

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('T2: Progress percent never exceeds 100 after double invocation', (t) => {
    tmpDir = createFixture();

    // Pre-load STATE.md with Completed Phases: 1, Total Phases: 1 (already 100%)
    // so that a blind +1 on a second call would yield 200%
    let stateContent = readStateMd(tmpDir);
    stateContent = stateContent.replace('**Completed Phases:** 0', '**Completed Phases:** 1');
    stateContent = stateContent.replace('**Total Phases:** 2', '**Total Phases:** 1');
    stateContent = stateContent.replace('**Progress:** 0%', '**Progress:** 100%');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateContent);

    // Also update ROADMAP to show just 1 phase total
    const roadmap = [
      '# Roadmap',
      '',
      '- [ ] Phase 01: Foundation',
      '',
      '### Phase 01: Foundation',
      '**Goal:** Build the foundation',
      '**Plans:** 1 plans',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 01. Foundation | 0/1 | Not started | - |',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);

    // First call
    capturePhaseComplete(t, tmpDir, '1');
    // Second call — this is the problematic one
    capturePhaseComplete(t, tmpDir, '1');

    const stateAfterBoth = readStateMd(tmpDir);

    // Check body Progress field
    const progressStr = extractField(stateAfterBoth, 'Progress');
    const fmPercent = extractFrontmatterField(stateAfterBoth, 'progress.percent');

    // Try to extract numeric percent from either source
    const bodyPercentMatch = progressStr && progressStr.match(/(\d+)%/);
    const bodyPercent = bodyPercentMatch ? parseInt(bodyPercentMatch[1], 10) : null;
    const fmPercentNum = fmPercent ? parseInt(fmPercent, 10) : null;

    // At least one of body or frontmatter percent must exist and be ≤ 100
    const anyPercent = bodyPercent ?? fmPercentNum;
    assert.ok(
      anyPercent !== null,
      `T2: Could not find any percent value in STATE.md\n\nSTATE:\n${stateAfterBoth}`,
    );
    assert.ok(
      anyPercent <= 100,
      `T2 FAILED: Progress percent exceeds 100.\n` +
      `Body Progress: "${progressStr}" (${bodyPercent}%), FM percent: ${fmPercentNum}%\n` +
      `This is the #4 unclamped-percent bug — (N+1)/total can exceed 100.\n\n` +
      `STATE:\n${stateAfterBoth}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Regressions: issue #1159 — Defect A
// VERIFICATION.md with `previous_status: gaps_found` in the body but
// `status: passed` in frontmatter must NOT emit a "has unresolved gaps" warning.
// The bug: /status: gaps_found/.test(fullContent) matches the substring inside
// `previous_status: gaps_found`, causing a false positive.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a minimal project fixture with a VERIFICATION.md file whose
 * frontmatter status is `verFmStatus` and whose body contains `previous_status: gaps_found`.
 * Phase 01 has a plan+summary; Phase 02 exists for next-phase detection.
 */
function createVerificationFixture(verFmStatus) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1159-verif-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  const phase01Dir = path.join(phasesDir, '01-foundation');
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Foundation',
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |',
    '| 02. API | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  // No REQUIREMENTS.md intentionally (not needed for this defect check)

  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');

  // The VERIFICATION.md has the CURRENT status in frontmatter but historical
  // `previous_status: gaps_found` in the body — this is the false-positive trigger.
  fs.writeFileSync(path.join(phase01Dir, '01-VERIFICATION.md'), [
    '---',
    `status: ${verFmStatus}`,
    'phase: "01"',
    '---',
    '',
    '# Verification',
    '',
    '<!-- Historical context from previous run -->',
    'previous_status: gaps_found',
    '',
    '## Summary',
    'All checks passed on re-run.',
    '',
  ].join('\n'));

  return tmpDir;
}

describe('issue #1159 (Defect A): VERIFICATION.md historical metadata must not trigger gap warning', () => {
  let tmpDir;

  afterEach(() => {
    cleanup(tmpDir);
  });

  test(
    '#1159-A-1: status:passed + previous_status:gaps_found in body → NO "has unresolved gaps" warning',
    () => {
      tmpDir = createVerificationFixture('passed');
      const { output } = runGsdTools(['phase', 'complete', '1'], tmpDir);
      // The output is JSON; parse and check warnings array
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      const gapWarnings = warnings.filter((w) => /unresolved gaps/i.test(w));
      assert.equal(
        gapWarnings.length,
        0,
        `#1159-A-1 FAILED: got false gap warning(s) when frontmatter status=passed.\n` +
        `Warnings: ${JSON.stringify(warnings)}\n` +
        `(The regex /status: gaps_found/ matched 'previous_status: gaps_found' in the body.)`,
      );
    },
  );

  test(
    '#1159-A-2 (boundary): status:gaps_found in frontmatter → blocks phase completion',
    () => {
      tmpDir = createVerificationFixture('gaps_found');
      const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);
      assert.equal(result.success, false, 'gaps_found verification must block phase completion');
      const parsed = JSON.parse(result.error);
      assert.equal(parsed.reason, 'phase_verification_incomplete');
      assert.match(parsed.message, /Gaps found/i);
    },
  );

  test(
    '#1159-A-3 (boundary): status:human_needed in frontmatter → blocks phase completion',
    () => {
      tmpDir = createVerificationFixture('human_needed');
      const result = runGsdTools(['--json-errors', 'phase', 'complete', '1'], tmpDir);
      assert.equal(result.success, false, 'human_needed verification must block phase completion');
      const parsed = JSON.parse(result.error);
      assert.equal(parsed.reason, 'phase_verification_incomplete');
      assert.match(parsed.message, /Human verification required/i);
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Regressions: issue #1159 — Defect B
// Requirement IDs (e.g. FILE-001) that appear under explicitly deferred/future/v2
// sections in REQUIREMENTS.md must NOT be flagged as "missing from Traceability".
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a minimal project fixture with a REQUIREMENTS.md that has:
 * - An active requirement ACTIVE-001 that IS in the Traceability table
 * - A deferred requirement DEFER-001 under a "Deferred v2 Requirements" heading
 *   that is NOT in the Traceability table (correctly out of scope)
 * - Optionally a truly-missing active requirement MISSING-001 (not in table)
 */
function createDeferredReqFixture({ includeMissingActive = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1159-deferred-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  const phase01Dir = path.join(phasesDir, '01-foundation');
  fs.mkdirSync(phase01Dir, { recursive: true });
  fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

  const missingActiveLines = includeMissingActive
    ? ['', '- **MISSING-001** Active req not in traceability table.']
    : [];

  fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
    '# Requirements',
    '',
    '## Functional Requirements',
    '',
    '- **ACTIVE-001** Core feature must work.',
    ...missingActiveLines,
    '',
    '## Deferred v2 Requirements',
    '',
    '- **DEFER-001** Nice-to-have for v2, explicitly out of scope.',
    '',
    '## Future Backlog',
    '',
    '- **FUTURE-001** Consider for next major release.',
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    '| ACTIVE-001 | Phase 01 | Pending |',
    '',
  ].join('\n'));

  // Roadmap references ACTIVE-001 for phase 01
  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Foundation',
    '- [ ] Phase 02: API',
    '',
    '### Phase 01: Foundation',
    '**Goal:** Build the foundation',
    '**Requirements:** ACTIVE-001',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Foundation | 0/1 | Not started | - |',
    '| 02. API | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Foundation',
    '**Status:** In progress',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n');
  fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n');
  writePassedVerificationFile(phase01Dir);

  return tmpDir;
}

describe('issue #1159 (Defect B): deferred/future requirement IDs must not trigger traceability warning', () => {
  let tmpDir;

  afterEach(() => {
    cleanup(tmpDir);
  });

  test(
    '#1159-B-1: IDs under "Deferred v2 Requirements" and "Future Backlog" sections → NO traceability warning',
    () => {
      tmpDir = createDeferredReqFixture({ includeMissingActive: false });
      const { output } = runGsdTools(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
      assert.equal(
        traceWarnings.length,
        0,
        `#1159-B-1 FAILED: got false traceability warning(s) for deferred/future IDs.\n` +
        `Warnings: ${JSON.stringify(warnings)}\n` +
        `(DEFER-001 and FUTURE-001 are under deferred/future sections and must be ignored.)`,
      );
    },
  );

  test(
    '#1159-B-2 (boundary): truly-missing ACTIVE ID (not in table, not in deferred section) → DOES warn',
    () => {
      tmpDir = createDeferredReqFixture({ includeMissingActive: true });
      const { output } = runGsdTools(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
      assert.ok(
        traceWarnings.length > 0,
        `#1159-B-2 FAILED: expected traceability warning for MISSING-001 (active, not in table) but got none.\n` +
        `Warnings: ${JSON.stringify(warnings)}`,
      );
      // Verify MISSING-001 is specifically mentioned
      const mentionsMissing = traceWarnings.some((w) => w.includes('MISSING-001'));
      assert.ok(
        mentionsMissing,
        `#1159-B-2 FAILED: warning exists but MISSING-001 not mentioned.\n` +
        `Traceability warnings: ${JSON.stringify(traceWarnings)}`,
      );
    },
  );

  test(
    '#1159-B-3 (boundary): deferred IDs must not contaminate warning even when active ID is also missing',
    () => {
      tmpDir = createDeferredReqFixture({ includeMissingActive: true });
      const { output } = runGsdTools(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
      // DEFER-001 and FUTURE-001 must NOT appear in the traceability warnings
      const mentionsDefer = traceWarnings.some((w) => w.includes('DEFER-001') || w.includes('FUTURE-001'));
      assert.ok(
        !mentionsDefer,
        `#1159-B-3 FAILED: deferred IDs (DEFER-001/FUTURE-001) appeared in traceability warning.\n` +
        `Traceability warnings: ${JSON.stringify(traceWarnings)}`,
      );
    },
  );

  test(
    '#1159-B-4 (subheading): IDs under sub-headings of a deferred section are also suppressed',
    () => {
      // Codex adversarial finding: splitting on EVERY heading failed to propagate
      // deferred status to sub-headings (e.g. "## Future Backlog" → "### Sub").
      // The fix uses heading-depth tracking so sub-headings inherit deferred state.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-1159-subhead-'));
      const planDir = path.join(tmpDir, '.planning');
      const phasesDir = path.join(planDir, 'phases');
      const phase01Dir = path.join(phasesDir, '01-foundation');
      fs.mkdirSync(phase01Dir, { recursive: true });
      fs.mkdirSync(path.join(phasesDir, '02-api'), { recursive: true });

      fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
        '# Requirements',
        '',
        '## Functional Requirements',
        '',
        '- **ACTIVE-001** Core feature.',
        '',
        '## Future Backlog',
        '',
        '### Sub-category A',
        '',
        '- **SUB-001** This is under a sub-heading of a deferred section.',
        '',
        '## Traceability',
        '',
        '| Requirement | Phase | Status |',
        '|-------------|-------|--------|',
        '| ACTIVE-001 | Phase 01 | Pending |',
        '',
      ].join('\n'));

      fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
        '# Roadmap',
        '',
        '- [ ] Phase 01: Foundation',
        '- [ ] Phase 02: API',
        '',
        '### Phase 01: Foundation',
        '**Goal:** Build the foundation',
        '**Requirements:** ACTIVE-001',
        '**Plans:** 1 plans',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 01. Foundation | 0/1 | Not started | - |',
        '| 02. API | 0/1 | Not started | - |',
        '',
      ].join('\n'));

      fs.writeFileSync(path.join(planDir, 'STATE.md'), [
        '# State',
        '',
        '**Current Phase:** 01',
        '**Completed Phases:** 0',
        '**Total Phases:** 2',
        '**Progress:** 0%',
        '',
      ].join('\n'));

      fs.writeFileSync(path.join(phase01Dir, '01-01-PLAN.md'), '# Plan 1\n');
      fs.writeFileSync(path.join(phase01Dir, '01-01-SUMMARY.md'), '# Summary 1\n');
      writePassedVerificationFile(phase01Dir);

      const { output } = runGsdTools(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
      const mentionsSub = traceWarnings.some((w) => w.includes('SUB-001'));
      assert.ok(
        !mentionsSub,
        `#1159-B-4 FAILED: SUB-001 (under sub-heading of deferred section) appeared in warning.\n` +
        `Traceability warnings: ${JSON.stringify(traceWarnings)}`,
      );
    },
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// #4906 Phase 2 (.gsd/phase/feat-4906-phase2-field-writes/50-test-matrix.md):
// cmdPhaseComplete's `**Plans:**` write migrated onto the PlanningDoc
// parse -> setFieldValue -> serialize seam (src/planning-document.cjs). Reuses
// createFixture/capturePhaseComplete (site-1 helpers, defined earlier in this
// same folded scope) rather than hand-rolling a new invocation path. Row
// numbers refer to the locked matrix; row 6 (bracketed human annotation vs
// template placeholder) is a site-2-only row and is already covered at
// tests/phase.test.cjs's "case 11" test (bug #3584 describe block above,
// "a bracketed human annotation is preserved verbatim, not mistaken for the
// template placeholder") — not duplicated here.
// ─────────────────────────────────────────────────────────────────────────────
describe('#4906 Phase 2: cmdPhaseComplete Plans-line seam migration (site 1)', () => {
  function fixtureWithPlansLines(phase1PlansLine, phase2PlansLine = '**Plans:** 0/1 plans') {
    const tmpDir = createFixture('gsd-4906-phase-');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const before = fs.readFileSync(roadmapPath, 'utf-8');
    const after = before
      .replace('**Plans:** 1 plans', phase1PlansLine)
      .replace('**Goal:** Build the API', `**Goal:** Build the API\n${phase2PlansLine}`);
    fs.writeFileSync(roadmapPath, after);
    return { tmpDir, roadmapPath };
  }

  function plansLines(content) {
    return content.split(/\r?\n/).filter((l) => l.trim().startsWith('**Plans:**'));
  }

  test('row 1 (#4852 regression): trailing prose on the Plans line survives a count bump', (t) => {
    const annotation = '— replanned per review';
    const { tmpDir, roadmapPath } = fixtureWithPlansLines(`**Plans:** 1 plans ${annotation}`);
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, `**Plans:** 1/1 plans complete ${annotation}`,
      'annotation must survive byte-for-byte after the count bump');
  });

  test('row 3: a Plans line with a real count and no trailing content updates cleanly', (t) => {
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** 1 plans');
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans:** 1/1 plans complete');
  });

  test('row 7: a missing Plans field does not crash phase.complete', (t) => {
    const tmpDir = createFixture('gsd-4906-row7-');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const before = fs.readFileSync(roadmapPath, 'utf-8');
    // Drop the `**Plans:**` line from Phase 01's own section entirely.
    const after = before.replace('**Plans:** 1 plans\n', '');
    fs.writeFileSync(roadmapPath, after);
    t.after(() => cleanup(tmpDir));
    // Must not throw — capturePhaseComplete throws on a non-zero exit.
    assert.doesNotThrow(() => capturePhaseComplete(t, tmpDir, '1'));
  });

  test('row 8: an unreadable sibling node in the confined window is surfaced, not silently dropped', (t) => {
    // Ragged table shape reused verbatim from tests/planning-document.test.cjs's
    // raggedTableSource() (row 8 there): a data row with fewer cells than the
    // header and no valid delimiter row for that mismatch — parsePlanningDoc
    // accepts it as a table NODE but marks it unreadable, so `serialize`
    // refuses the whole section splice (ADR-4910 amendment).
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** 1 plans');
    const before = fs.readFileSync(roadmapPath, 'utf-8');
    const ragged = ['', '| A | B |', '|---|---|', '| onlyone |', ''].join('\n');
    fs.writeFileSync(roadmapPath, before.replace('**Plans:** 1 plans\n', `**Plans:** 1 plans\n${ragged}`));
    t.after(() => cleanup(tmpDir));
    const stdout = capturePhaseComplete(t, tmpDir, '1');
    const result = JSON.parse(stdout);
    assert.deepEqual(result.preservation_warnings, [{ field: 'Plans', reason: 'unreadable-nodes' }],
      'the refusal must be surfaced via preservation_warnings, not silently swallowed');
    const [line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans:** 1 plans', 'the Plans field itself must stay unchanged, not corrupted');
  });

  test('row 9: the write does not escape its confinement window into a sibling phase', (t) => {
    const annotation = '— do not touch';
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** 1 plans', `**Plans:** 0/1 plans ${annotation}`);
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [phase1Line, phase2Line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(phase1Line, '**Plans:** 1/1 plans complete', 'phase 1 (the target) is rewritten');
    assert.equal(phase2Line, `**Plans:** 0/1 plans ${annotation}`,
      "phase 2's own Plans line must stay untouched by phase 1's write");
  });

  test('row 10: a migrated Plans write round-trips identically through the seam\'s own read path', (t) => {
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** 1 plans');
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const { parsePlanningDoc, findField, readNode } = require('../gsd-core/bin/lib/planning-document.cjs');
    const parsed = parsePlanningDoc(written, 'ROADMAP.md');
    assert.ok(parsed.ok, 'the written ROADMAP.md must remain parseable by the same seam');
    const fieldId = findField(parsed.value, 'Plans');
    assert.ok(fieldId, 'the Plans field must still be locatable');
    const read = readNode(parsed.value, fieldId);
    assert.ok(read.ok, 'the Plans field must remain readable');
    assert.equal(read.value, '1/1 plans complete', 'round-tripped value matches exactly what was computed');
  });

  test('row 12: the Plans-line migration is CRLF-safe', (t) => {
    const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
    const annotation = '— crlf annotation';
    const { tmpDir, roadmapPath } = fixtureWithPlansLines(`**Plans:** 1 plans ${annotation}`);
    const lf = fs.readFileSync(roadmapPath, 'utf-8');
    fs.writeFileSync(roadmapPath, splitLines(lf).join('\r\n'));
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const [line] = splitLines(written).filter((l) => l.trim().startsWith('**Plans:**'));
    assert.equal(line, `**Plans:** 1/1 plans complete ${annotation}`,
      'CRLF source must not corrupt the offset or strand/duplicate the annotation');
  });

  test('row 13: phase.cts and roadmap.cts write identical Plans-line text for the same inputs', (t) => {
    // Parity proof (Decision 2): both sites route through the same
    // planning-document seam and must produce byte-identical text for the
    // same summaryCount/planCount/isComplete inputs — never asserted by
    // grepping for the deleted regex literals.
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** 1 plans');
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [phaseSiteLine] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));

    const roadmapMod = require('../gsd-core/bin/lib/roadmap.cjs');
    const rmTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4906-row13-roadmap-'));
    t.after(() => cleanup(rmTmp));
    const planningDir = path.join(rmTmp, '.planning');
    fs.mkdirSync(planningDir, { recursive: true });
    fs.writeFileSync(path.join(planningDir, 'config.json'), JSON.stringify({ project_code: 'TEST' }));
    fs.writeFileSync(
      path.join(planningDir, 'ROADMAP.md'),
      [
        '# Roadmap', '',
        '- [ ] **Phase 10: Test Phase**', '',
        '### Phase 10: Test Phase',
        '**Goal:** goal',
        '**Plans:** 1 plans', '',
        '## Progress', '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 10 Test Phase | 0/1 | Not started | - |', '',
      ].join('\n'),
    );
    const rmPhaseDir = path.join(planningDir, 'phases', '10-test-phase');
    fs.mkdirSync(rmPhaseDir, { recursive: true });
    fs.writeFileSync(path.join(rmPhaseDir, '10-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(rmPhaseDir, '10-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(rmPhaseDir, '10-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
    let captured = '';
    const origWriteSync = fs.writeSync;
    t.mock.method(fs, 'writeSync', (fd, ...args) => {
      if (fd === 1) {
        const buf = args[0];
        captured += Buffer.isBuffer(buf) ? buf.toString('utf-8') : String(buf);
        return Buffer.isBuffer(buf) ? buf.length : Buffer.byteLength(String(buf));
      }
      if (fd === 2) return Buffer.isBuffer(args[0]) ? args[0].length : Buffer.byteLength(String(args[0]));
      return origWriteSync.call(fs, fd, ...args);
    });
    roadmapMod.cmdRoadmapUpdatePlanProgress(stubProjectContext(rmTmp), '10', false);
    void captured;
    const [roadmapSiteLine] = fs.readFileSync(path.join(planningDir, 'ROADMAP.md'), 'utf-8')
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('**Plans:**'));

    assert.equal(phaseSiteLine, '**Plans:** 1/1 plans complete');
    assert.equal(roadmapSiteLine, '**Plans:** 1/1 plans complete',
      'both sites must produce byte-identical Plans-line text for the same 1/1-complete inputs');
    assert.equal(phaseSiteLine, roadmapSiteLine);
  });

  test('row 6 (site-1 arm 3, review finding): a bracketed human annotation is left untouched, not overwritten', (t) => {
    // Isolated adversarial review (#4906 Phase 2) caught that this site's
    // migration preserved its OLD unconditional-overwrite behavior instead
    // of adopting arm 3 from roadmap.cts's sibling classification — a
    // freeform/bracketed annotation with no count-token prefix must stay
    // untouched, exactly as the design doc's Behavior table row 4 requires
    // and exactly as roadmap.cts's own "case 11" (#3584 Finding A) already
    // proves for site 2.
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** [Deferred pending re-scope]');
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans:** [Deferred pending re-scope]',
      'a bracketed human annotation is arm 3 (freeform), never a template placeholder or a count token, and must not be overwritten');
  });

  test('row 6 (site-1 arm 2): the fresh-template placeholder wording is still replaced with the computed count', (t) => {
    const { tmpDir, roadmapPath } = fixtureWithPlansLines('**Plans:** [Number of plans, e.g., "3 plans" or "TBD"]');
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const [line] = plansLines(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans:** 1/1 plans complete',
      'the template placeholder is arm 2 and must still be replaced with the real count');
  });

  test('#1163 parity: a plain (non-bold) Plans: line still gets its count updated', (t) => {
    // roadmap.cts's sibling site has a real, pre-existing regression test
    // for this exact legacy shape (tests/roadmap.test.cjs, "regressions:
    // insert missing plan rows (#1163)") — caught missing here by gsd-test,
    // since this migration's first version only handled the BOLD_FIELD_RE
    // grammar and silently no-op'd on a plain `Plans:` line. Fixed in
    // src/phase.cts's writePlansField with the same caller-side fallback
    // roadmap.cts uses, kept in parity per Decision 2.
    const tmpDir = createFixture('gsd-4906-plain-plans-');
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    const before = fs.readFileSync(roadmapPath, 'utf-8');
    const after = before.replace('**Plans:** 1 plans', 'Plans: 0/1 plans executed');
    fs.writeFileSync(roadmapPath, after);
    t.after(() => cleanup(tmpDir));
    capturePhaseComplete(t, tmpDir, '1');
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const line = written.split(/\r?\n/).find((l) => l.trim().startsWith('Plans:'));
    assert.equal(line, 'Plans: 1/1 plans complete',
      'a plain (non-bold) Plans: line must still be updated, not silently skipped');
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2502-insert-phase-state-update.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2502-insert-phase-state-update (consolidation epic #1969 B4 #1973)", () => {
// allow-test-rule: source-text-is-the-product (see #2502)
// Workflow .md / agent .md / command .md / reference .md files — their text
// IS what the runtime loads. Testing text content tests the deployed contract.
// Per CONTRIBUTING.md exception matrix.

/**
 * Regression test for #2502: insert-phase does not update STATE.md's
 * next-phase recommendation after inserting a decimal phase.
 *
 * Root cause: insert-phase.md's update_project_state step only added a
 * "Roadmap Evolution" note to STATE.md, but never updated the "Current Phase"
 * / next-run recommendation to point at the newly inserted phase.
 *
 * Fix: insert-phase.md must include a step that updates STATE.md's next-phase
 * pointer (current_phase / next recommended run) to the newly inserted phase.
 */

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const INSERT_PHASE_PATH = path.join(
  __dirname, '..', 'gsd-core', 'workflows', 'insert-phase.md'
);

describe('bug-2502: insert-phase must update STATE.md next-phase recommendation', () => {
  test('insert-phase.md exists', () => {
    assert.ok(fs.existsSync(INSERT_PHASE_PATH), 'insert-phase.md should exist');
  });

  test('insert-phase.md contains a STATE.md next-phase update instruction', () => {
    const content = fs.readFileSync(INSERT_PHASE_PATH, 'utf-8');

    // Must reference STATE.md and the concept of updating the next/current phase pointer
    const mentionsStateUpdate = (
      /STATE\.md.{0,200}(next.phase|current.phase|next.run|recommendation)/is.test(content) ||
      /(next.phase|current.phase|next.run|recommendation).{0,200}STATE\.md/is.test(content)
    );

    assert.ok(
      mentionsStateUpdate,
      'insert-phase.md must instruct updating STATE.md\'s next-phase recommendation to point to the newly inserted phase'
    );
  });

  test('insert-phase.md update_project_state step covers next-phase pointer', () => {
    const content = fs.readFileSync(INSERT_PHASE_PATH, 'utf-8');

    // eslint-disable-next-line local/no-unbounded-quantifier -- parses this repo's own workflow .md content, fixed-size author-controlled content
    const stepMatch = content.match(/<step name="update_project_state">([\s\S]*?)<\/step>/i);
    assert.ok(stepMatch, 'insert-phase.md must contain update_project_state step');
    const stepContent = stepMatch[1];

    const hasNextPhasePointerUpdate = (
      /\bcurrent[_ -]?phase\b/i.test(stepContent) ||
      /\bnext[_ -]?phase\b/i.test(stepContent) ||
      /\bnext recommended run\b/i.test(stepContent)
    );

    assert.ok(
      hasNextPhasePointerUpdate,
      'insert-phase.md update_project_state step must update STATE.md\'s next-phase pointer (current_phase) to the inserted decimal phase'
    );
  });
});
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Regressions: issue #2316 — phase complete ghost REQ-ID / silent-discard defects
//
// ROADMAP.md may cite a REQ-ID in a phase's `**Requirements:**` line that was
// never registered anywhere in REQUIREMENTS.md (neither its body nor its
// Traceability table). The only existing cross-check compares REQUIREMENTS.md's
// own body against its own Traceability table — it never consults the REQ-IDs
// ROADMAP actually cites — so such a "ghost" REQ-ID is invisible: the checkbox/
// Traceability write for it silently matches nothing, and the command reports
// `requirements_updated: true, warnings: []` identically to a run that wrote
// something real.
//
// Contract asserted by #2316-3: `requirements_updated` reflects whether
// REQUIREMENTS.md's content actually changed (before !== after write), not
// merely whether the file existed in the transaction.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a 3-phase fixture:
 *   Phase 01 "known"  — cites KNOWN-01, which IS registered in REQUIREMENTS.md
 *                       (body checkbox + Traceability row). CONTROL phase.
 *   Phase 02 "orphan" — cites ORPHAN-01, ORPHAN-02, which are registered
 *                       NOWHERE in REQUIREMENTS.md. BUG phase.
 *   Phase 03 "tbd"    — carries the literal `**Requirements**: TBD` placeholder
 *                       seeded by phase.add/-batch/-insert. BOUNDARY phase:
 *                       "TBD" itself must never be treated as a ghost REQ-ID.
 */
function build2316GhostReqFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2316-ghost-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  const phase1Dir = path.join(phasesDir, '01-known');
  const phase2Dir = path.join(phasesDir, '02-orphan');
  const phase3Dir = path.join(phasesDir, '03-tbd');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.mkdirSync(phase2Dir, { recursive: true });
  fs.mkdirSync(phase3Dir, { recursive: true });

  fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
    '# Requirements',
    '',
    '## Functional Requirements',
    '',
    '- [ ] **KNOWN-01** Known and registered requirement.',
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    '| KNOWN-01 | Phase 01 | Pending |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Known',
    '- [ ] Phase 02: Orphan',
    '- [ ] Phase 03: Tbd',
    '',
    '### Phase 01: Known',
    '**Goal:** Build the known thing',
    '**Requirements:** KNOWN-01',
    '**Plans:** 1 plans',
    '',
    '### Phase 02: Orphan',
    '**Goal:** Build the orphan thing',
    '**Requirements:** ORPHAN-01, ORPHAN-02',
    '**Plans:** 1 plans',
    '',
    '### Phase 03: Tbd',
    '**Goal:** Not yet mapped',
    '**Requirements**: TBD',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Known | 0/1 | Not started | - |',
    '| 02. Orphan | 0/1 | Not started | - |',
    '| 03. Tbd | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    '# State',
    '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Known',
    '**Status:** In progress',
    '**Completed Phases:** 0',
    '**Total Phases:** 3',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  for (const [dir, n] of [[phase1Dir, '01'], [phase2Dir, '02'], [phase3Dir, '03']]) {
    fs.writeFileSync(path.join(dir, `${n}-01-PLAN.md`), '# Plan\nDo the work.\n');
    fs.writeFileSync(path.join(dir, `${n}-01-SUMMARY.md`), '# Summary\nDone.\n');
  }

  // #4972: these fixtures assert the ABSENCE of unrelated warnings; the verify:post audits (on by default) would add theirs.
  fs.writeFileSync(path.join(planDir, 'config.json'), JSON.stringify({ workflow: { security_enforcement: false, nyquist_validation: false } }));
  return { tmpDir, planDir };
}

describe('issue #2316: phase complete ghost REQ-ID / silent-discard defects', () => {
  test(
    '#2316-1: ROADMAP-cited REQ-ID absent from REQUIREMENTS.md entirely → phase complete must report non-empty warnings naming the ghost ID(s)',
    () => {
      const { tmpDir } = build2316GhostReqFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '2'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.length > 0,
          `#2316-1 FAILED: expected non-empty warnings for ghost REQ-IDs ORPHAN-01/ORPHAN-02 ` +
          `(cited by ROADMAP Phase 02 but registered nowhere in REQUIREMENTS.md), got warnings:[].\n` +
          `Full output: ${output}`,
        );
        assert.ok(
          warnings.some((w) => w.includes('ORPHAN-01')),
          `#2316-1 FAILED: warnings must name ORPHAN-01, got: ${JSON.stringify(warnings)}`,
        );
        assert.ok(
          warnings.some((w) => w.includes('ORPHAN-02')),
          `#2316-1 FAILED: warnings must name ORPHAN-02, got: ${JSON.stringify(warnings)}`,
        );
        assert.strictEqual(
          parsed.has_warnings, true,
          `#2316-1 FAILED: has_warnings must be true when ghost REQ-IDs are cited, got: ${JSON.stringify(parsed)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2316-2 (control): a phase citing only a registered REQ-ID still ticks the checkbox + flips the Traceability row, and does not warn',
    () => {
      const { tmpDir, planDir } = build2316GhostReqFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        assert.deepStrictEqual(
          parsed.warnings || [], [],
          `#2316-2 FAILED: control phase (KNOWN-01 is registered) must not warn, got: ${JSON.stringify(parsed.warnings)}`,
        );
        assert.strictEqual(parsed.has_warnings, false, '#2316-2 FAILED: has_warnings must be false for the control phase');

        const reqContent = fs.readFileSync(path.join(planDir, 'REQUIREMENTS.md'), 'utf-8');
        assert.ok(
          /-\s*\[x\]\s*\*\*KNOWN-01\*\*/.test(reqContent),
          `#2316-2 FAILED: checkbox for KNOWN-01 must be ticked.\nREQUIREMENTS.md:\n${reqContent}`,
        );
        assert.ok(
          /\|\s*KNOWN-01\s*\|\s*Phase 01\s*\|\s*Complete\s*\|/.test(reqContent),
          `#2316-2 FAILED: Traceability row for KNOWN-01 must flip to Complete.\nREQUIREMENTS.md:\n${reqContent}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2316-3: requirements_updated must reflect whether REQUIREMENTS.md content actually changed, not merely that the file existed in the transaction',
    () => {
      // Case A (BUG): nothing written (ghost REQ-IDs only) → requirements_updated must be false.
      const ghost = build2316GhostReqFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '2'], ghost.tmpDir);
        const parsed = JSON.parse(output);
        assert.strictEqual(
          parsed.requirements_updated, false,
          `#2316-3a FAILED: requirements_updated must be false when REQUIREMENTS.md content did not change ` +
          `(ghost REQ-IDs ORPHAN-01/ORPHAN-02 match nothing to tick or flip).\nFull output: ${output}`,
        );
      } finally {
        cleanup(ghost.tmpDir);
      }

      // Case B (CONTROL): a real write landed → requirements_updated must remain true.
      // Guards against a fix that over-broadens to "always false".
      const known = build2316GhostReqFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], known.tmpDir);
        const parsed = JSON.parse(output);
        assert.strictEqual(
          parsed.requirements_updated, true,
          `#2316-3b FAILED: requirements_updated must remain true when a real checkbox/Traceability write landed.\n` +
          `Full output: ${output}`,
        );
      } finally {
        cleanup(known.tmpDir);
      }
    },
  );

  test(
    '#2316-7 (boundary): the literal "**Requirements**: TBD" placeholder seeded by phase.add/-batch/-insert must not produce a ghost-ID warning for the token "TBD"',
    () => {
      const { tmpDir } = build2316GhostReqFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '3'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          !warnings.some((w) => /\bTBD\b/.test(w)),
          `#2316-7 FAILED: the TBD placeholder must not be treated as a ghost REQ-ID, got warnings: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );
});

/**
 * Build a 2-phase fixture where REQUIREMENTS.md has ONE body section (name
 * controlled by `heading`) containing a REQ-ID (PRESET-01) that is absent from
 * the Traceability table. `heading` is the only variable across callers, so
 * this isolates the DEFERRED_HEADING_RE / milestone-aware-version-heading
 * behavior precisely.
 *
 * `milestone` (default `v1.3`, #2334 BLOCKER regression guard) is written
 * into STATE.md's `milestone:` frontmatter so a `## v<N> ...` heading resolves
 * deterministically against the current milestone's MAJOR version instead of
 * silently exercising the "milestone unresolved" fail-safe path. Pass `null`
 * to omit the field entirely (fail-safe probe).
 *
 * `bodyProse`, when given, is inserted as its own paragraph directly under
 * `heading` and above the PRESET-01 line — used to pin the shipped
 * `templates/requirements.md` shape, where the deferred-ness lives in body
 * prose ("Deferred to future release...") rather than in the heading text.
 */
function build2316HeadingFixture(heading, milestone = 'v1.3', bodyProse = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2316-heading-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  const phase1Dir = path.join(phasesDir, '01-preset');
  const phase2Dir = path.join(phasesDir, '02-next');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.mkdirSync(phase2Dir, { recursive: true });

  fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
    '# Requirements',
    '',
    heading,
    '',
    ...(bodyProse ? [bodyProse, ''] : []),
    '- **PRESET-01** Body requirement missing from traceability table.',
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Preset',
    '- [ ] Phase 02: Next',
    '',
    '### Phase 01: Preset',
    '**Goal:** Build preset',
    '**Requirements:** TBD',
    '**Plans:** 1 plans',
    '',
    '### Phase 02: Next',
    '**Goal:** whatever',
    '**Requirements:** TBD',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Preset | 0/1 | Not started | - |',
    '| 02. Next | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    ...(milestone !== null ? ['---', `milestone: ${milestone}`, '---'] : []),
    '# State',
    '',
    '**Current Phase:** 01',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  for (const [dir, n] of [[phase1Dir, '01'], [phase2Dir, '02']]) {
    fs.writeFileSync(path.join(dir, `${n}-01-PLAN.md`), '# Plan\nDo the work.\n');
    fs.writeFileSync(path.join(dir, `${n}-01-SUMMARY.md`), '# Summary\nDone.\n');
  }

  return tmpDir;
}

describe('issue #2316 (Secondary A): DEFERRED_HEADING_RE\'s bare `v\\d+` alternative over-matches an active heading', () => {
  test(
    '#2316-4a: "## v1 Requirements" heading with a body REQ-ID missing from the Traceability table must still surface the body-vs-table warning (an active "v1" heading is not deferred)',
    () => {
      const tmpDir = build2316HeadingFixture('## v1 Requirements');
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => /PRESET-01/.test(w) && /Traceability/i.test(w)),
          `#2316-4a FAILED: expected a body-vs-table Traceability warning naming PRESET-01 under the ` +
          `"## v1 Requirements" heading (the bare v\\d+ regex alternative wrongly treats it as deferred), ` +
          `got warnings: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2316-4b (control): "## Functional" heading (identical fixture, non-versioned heading name) must surface the same body-vs-table warning',
    () => {
      const tmpDir = build2316HeadingFixture('## Functional');
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => /PRESET-01/.test(w) && /Traceability/i.test(w)),
          `#2316-4b FAILED: control heading "## Functional" must also warn for PRESET-01, got warnings: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2334 BLOCKER: "## v2 Requirements" heading with the shipped templates/requirements.md body prose ("Deferred to future release. Tracked but not in current roadmap."), milestone v1.3 -> the bare v\\d+ heading must be treated as deferred (SAME major-version mismatch: v2 != v1) and NOT surface the body-vs-table warning',
    () => {
      // Fixture copied VERBATIM from gsd-core/templates/requirements.md:35-37.
      const tmpDir = build2316HeadingFixture(
        '## v2 Requirements',
        'v1.3',
        'Deferred to future release. Tracked but not in current roadmap.',
      );
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
        assert.strictEqual(
          traceWarnings.length, 0,
          `#2334 BLOCKER FAILED: "## v2 Requirements" under milestone v1.3 (the shipped template's OWN deferred ` +
          `section — #1159's original fix target) must stay suppressed, got: ${JSON.stringify(traceWarnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2334 BLOCKER (milestone-unresolved fail-safe): "## v1 Requirements" heading with NO milestone field in STATE.md must fall back to the OLD pre-#2316-4a behavior and suppress the warning (a false "deferred" only ever suppresses, never spams)',
    () => {
      const tmpDir = build2316HeadingFixture('## v1 Requirements', /* milestone */ null);
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
        assert.strictEqual(
          traceWarnings.length, 0,
          `#2334 fail-safe FAILED: with no resolvable milestone, "## v1 Requirements" must fall back to treating ` +
          `v\\d+ as deferred (suppress), got: ${JSON.stringify(traceWarnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  for (const heading of ['## Deferred', '## Backlog', '## Future']) {
    test(
      `#2316-5: genuinely deferred heading "${heading}" must still suppress the body-vs-table warning (regression guard — #1159 introduced this filter deliberately; the v\\d+ fix must not remove deferred/backlog/future detection)`,
      () => {
        const tmpDir = build2316HeadingFixture(heading);
        try {
          const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
          const parsed = JSON.parse(output);
          const warnings = parsed.warnings || [];
          const traceWarnings = warnings.filter((w) => /Traceability/i.test(w));
          assert.strictEqual(
            traceWarnings.length, 0,
            `#2316-5 FAILED: heading "${heading}" must still be treated as deferred (no warning), ` +
            `got: ${JSON.stringify(traceWarnings)}`,
          );
        } finally {
          cleanup(tmpDir);
        }
      },
    );
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// #2334 HIGH 2 / HIGH 3: ghost-REQ-ID classification must probe the ACTUAL
// write surfaces (checkbox + Traceability row, case-insensitive — mirroring
// milestone.cts's notFound/hasRow/doneCheckbox classification), not set-diff
// the deferred-filtered/case-sensitive bodyReqIds/tableReqIds indexes; and the
// cited-REQ-ID tokenizer must be filtered to the REQ-ID shape before it ever
// feeds a warning.
// ─────────────────────────────────────────────────────────────────────────────

function build2334GhostSurfaceFixture({ reqBody, roadmapRequirementsLine, traceabilityRows = [] }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2334-ghost-surface-'));
  const planDir = path.join(tmpDir, '.planning');
  const phasesDir = path.join(planDir, 'phases');
  const phase1Dir = path.join(phasesDir, '01-preset');
  const phase2Dir = path.join(phasesDir, '02-next');
  fs.mkdirSync(phase1Dir, { recursive: true });
  fs.mkdirSync(phase2Dir, { recursive: true });

  fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
    '# Requirements',
    '',
    ...reqBody,
    '',
    '## Traceability',
    '',
    '| Requirement | Phase | Status |',
    '|-------------|-------|--------|',
    ...traceabilityRows,
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap',
    '',
    '- [ ] Phase 01: Preset',
    '- [ ] Phase 02: Next',
    '',
    '### Phase 01: Preset',
    '**Goal:** Build preset',
    `**Requirements**: ${roadmapRequirementsLine}`,
    '**Plans:** 1 plans',
    '',
    '### Phase 02: Next',
    '**Goal:** whatever',
    '**Requirements:** TBD',
    '**Plans:** 1 plans',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Preset | 0/1 | Not started | - |',
    '| 02. Next | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    '---', 'milestone: v1.3', '---',
    '# State',
    '',
    '**Current Phase:** 01',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  for (const [dir, n] of [[phase1Dir, '01'], [phase2Dir, '02']]) {
    fs.writeFileSync(path.join(dir, `${n}-01-PLAN.md`), '# Plan\nDo the work.\n');
    fs.writeFileSync(path.join(dir, `${n}-01-SUMMARY.md`), '# Summary\nDone.\n');
  }

  // #4972: these fixtures assert the ABSENCE of unrelated warnings; the verify:post audits (on by default) would add theirs.
  fs.writeFileSync(path.join(planDir, 'config.json'), JSON.stringify({ workflow: { security_enforcement: false, nyquist_validation: false } }));
  return tmpDir;
}

describe('issue #2334: ghost-REQ-ID classification must probe write surfaces, not lossy indexes', () => {
  test(
    '#2334 HIGH 2a: an ID under "## Deferred" whose checkbox this run TICKS must NOT be reported as a ghost',
    () => {
      const tmpDir = build2334GhostSurfaceFixture({
        reqBody: ['## Deferred', '', '- [ ] **KNOWN-01**: some deferred requirement'],
        roadmapRequirementsLine: '[KNOWN-01]',
      });
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.ok(
          /-\s*\[x\]\s*\*\*KNOWN-01\*\*/i.test(reqContent),
          `#2334 HIGH 2a FAILED (fixture invariant): checkbox for KNOWN-01 must have been ticked.\n${reqContent}`,
        );
        assert.ok(
          !warnings.some((w) => /not registered anywhere/i.test(w) && /KNOWN-01/i.test(w)),
          `#2334 HIGH 2a FAILED: KNOWN-01 (checkbox ticked this run, under a Deferred heading) must not be ` +
          `reported as a ghost, got: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2334 HIGH 2b: a case-mismatched citation ("known-01" vs "**KNOWN-01**") whose write lands must NOT be reported as a ghost',
    () => {
      const tmpDir = build2334GhostSurfaceFixture({
        reqBody: ['## Active', '', '- [ ] **KNOWN-01**: some active requirement'],
        roadmapRequirementsLine: '[known-01]',
        traceabilityRows: ['| KNOWN-01 | Phase 1 | Pending |'],
      });
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.ok(
          /-\s*\[x\]\s*\*\*KNOWN-01\*\*/i.test(reqContent),
          `#2334 HIGH 2b FAILED (fixture invariant): checkbox must have been ticked.\n${reqContent}`,
        );
        const traceabilityRow = reqContent.split(/\r?\n/)
          .filter((l) => l.trim().startsWith('|'))
          .map((l) => splitTableRow(l))
          .find((cells) => cells[0] && cells[0].trim().toLowerCase() === 'known-01');
        assert.ok(
          traceabilityRow && /^Complete$/i.test(traceabilityRow[traceabilityRow.length - 1].trim()),
          `#2334 HIGH 2b FAILED (fixture invariant): Traceability row must have flipped to Complete.\n${reqContent}`,
        );
        assert.strictEqual(parsed.requirements_updated, true, '#2334 HIGH 2b FAILED: requirements_updated must be true');
        assert.ok(
          !warnings.some((w) => /not registered anywhere/i.test(w)),
          `#2334 HIGH 2b FAILED: a case-mismatched citation whose write landed must not warn as a ghost, ` +
          `got: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2334 HIGH 3: the shipped templates/roadmap.md inline-HTML-comment Requirements line must not warn to register "<!--", "brackets", "optional", "parser", "handles", "both", "formats", or "-->"',
    () => {
      const tmpDir = build2334GhostSurfaceFixture({
        reqBody: ['## Active', '', '- [ ] **REQ-01**: something'],
        roadmapRequirementsLine: '[REQ-01, REQ-02]  <!-- brackets optional, parser handles both formats -->',
        traceabilityRows: ['| REQ-01 | Phase 1 | Pending |'],
      });
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const junkTokens = ['<!--', 'brackets', 'optional', 'parser', 'handles', 'both', 'formats', '-->'];
        for (const token of junkTokens) {
          assert.ok(
            !warnings.some((w) => w.includes(token)),
            `#2334 HIGH 3 FAILED: warnings must not name the non-REQ-ID token "${token}" from the inline HTML ` +
            `comment, got: ${JSON.stringify(warnings)}`,
          );
        }
        // REQ-02 is a genuine, shape-valid, unregistered REQ-ID — it MUST
        // still be flagged (the shape filter must not over-broaden to
        // silence real ghosts).
        assert.ok(
          warnings.some((w) => /not registered anywhere/i.test(w) && /REQ-02/.test(w)),
          `#2334 HIGH 3 FAILED: REQ-02 (real, shape-valid, unregistered REQ-ID) must still be flagged as a ` +
          `ghost, got: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );

  test(
    '#2334 HIGH 3 (boundary): "**Requirements:** None" must not warn to register the literal word "None"',
    () => {
      const tmpDir = build2334GhostSurfaceFixture({
        reqBody: ['## Active'],
        roadmapRequirementsLine: 'None',
      });
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          !warnings.some((w) => /\bNone\b/.test(w)),
          `#2334 HIGH 3 boundary FAILED: "None" must not be treated as a cited REQ-ID, got: ${JSON.stringify(warnings)}`,
        );
      } finally {
        cleanup(tmpDir);
      }
    },
  );
});

// ── #4731 review follow-up — the phase-complete citation scan must stop at the ─
// section's own table. The inline lookahead the first cut used stopped only at
// the next `**Bold**` label or end-of-section, so a Requirements field followed
// by a table bled every ID-shaped cell after it into the citation scan — and
// phase complete then ticked other phases' checkboxes and flipped their
// Traceability rows. The shared extractor stops at headings, table rows, and
// blank lines; these pins hold that boundary.
describe('#4731 review follow-up: Requirements citation scan stops at the section table', () => {
  function build4731TableBleedFixture() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-4731-table-bleed-'));
    const planDir = path.join(tmpDir, '.planning');
    const phase1Dir = path.join(planDir, 'phases', '01-preset');
    const phase2Dir = path.join(planDir, 'phases', '02-next');
    fs.mkdirSync(phase1Dir, { recursive: true });
    fs.mkdirSync(phase2Dir, { recursive: true });

    // REQ-99 belongs to phase 02 — it sits in phase 01's deliverables table and
    // is still Pending in REQUIREMENTS.md. Phase 01's own IDs are hard-wrapped
    // across three lines (the #4731 shape).
    fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), [
      '# Requirements',
      '',
      '## Active',
      '',
      '- [ ] **REQ-11**: first wrapped requirement',
      '- [ ] **REQ-12**: second wrapped requirement',
      '- [ ] **REQ-13**: third wrapped requirement',
      '- [ ] **REQ-99**: phase 02 requirement, still pending',
      '',
      '## Traceability',
      '',
      '| Requirement | Phase | Status |',
      '|-------------|-------|--------|',
      '| REQ-11 | Phase 1 | Pending |',
      '| REQ-12 | Phase 1 | Pending |',
      '| REQ-13 | Phase 1 | Pending |',
      '| REQ-99 | Phase 2 | Pending |',
      '',
    ].join('\n'));

    fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
      '# Roadmap',
      '',
      '- [ ] Phase 01: Preset',
      '- [ ] Phase 02: Next',
      '',
      '### Phase 01: Preset',
      '**Goal:** Build preset',
      '**Requirements**: REQ-11,',
      'REQ-12,',
      'REQ-13',
      '',
      '| Deliverable | Requirement |',
      '|-------------|-------------|',
      '| Widget | REQ-99 |',
      '',
      '**Plans:** 1 plans',
      '',
      '### Phase 02: Next',
      '**Goal:** whatever',
      '**Requirements:** REQ-99',
      '**Plans:** 1 plans',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 01. Preset | 0/1 | Not started | - |',
      '| 02. Next | 0/1 | Not started | - |',
      '',
    ].join('\n'));

    fs.writeFileSync(path.join(planDir, 'STATE.md'), [
      '---', 'milestone: v1.3', '---',
      '# State',
      '',
      '**Current Phase:** 01',
      '**Completed Phases:** 0',
      '**Total Phases:** 2',
      '**Progress:** 0%',
      '',
    ].join('\n'));

    for (const [dir, n] of [[phase1Dir, '01'], [phase2Dir, '02']]) {
      fs.writeFileSync(path.join(dir, `${n}-01-PLAN.md`), '# Plan\nDo the work.\n');
      fs.writeFileSync(path.join(dir, `${n}-01-SUMMARY.md`), '# Summary\nDone.\n');
    }

    return tmpDir;
  }

  test(
    '#4731-followup: a wrapped Requirements field followed by a table cites ONLY the wrapped IDs — the table\'s REQ-99 stays Pending',
    () => {
      const tmpDir = build4731TableBleedFixture();
      try {
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        for (const id of ['REQ-11', 'REQ-12', 'REQ-13']) {
          assert.ok(
            new RegExp(`-\\s*\\[x\\]\\s*\\*\\*${id}\\*\\*`, 'i').test(reqContent),
            `#4731-followup FAILED (fixture invariant): ${id} is cited by the wrapped Requirements field and must be ticked.\n${reqContent}`,
          );
        }
        // The discriminator: REQ-99 appears AFTER the field (in the section's
        // deliverables table) — the scan must have stopped at the table.
        assert.ok(
          /-\s*\[\s\]\s*\*\*REQ-99\*\*/i.test(reqContent),
          `#4731-followup FAILED: REQ-99 lives in the table AFTER the Requirements field (it belongs to phase 02) ` +
          `and must NOT have been ticked by phase 01's completion scan.\n${reqContent}`,
        );
        const req99Row = reqContent.split(/\r?\n/)
          .filter((l) => l.trim().startsWith('|'))
          .map((l) => splitTableRow(l))
          .find((cells) => cells[0] && cells[0].trim().toLowerCase() === 'req-99');
        assert.ok(
          req99Row && /^Pending$/i.test(req99Row[req99Row.length - 1].trim()),
          `#4731-followup FAILED: REQ-99's Traceability row must stay Pending — the citation scan bled into the table.\n${reqContent}`,
        );
        assert.ok(
          !warnings.some((w) => /not registered anywhere/i.test(w) && /REQ-99/i.test(w)),
          `#4731-followup FAILED: REQ-99 must not surface as a ghost — it is registered; the scan just must not reach it, ` +
          `got: ${JSON.stringify(warnings)}`,
        );
        assert.strictEqual(parsed.requirements_updated, true, "#4731-followup FAILED (fixture invariant): the phase's own IDs must have been written");
      } finally {
        cleanup(tmpDir);
      }
    },
  );
});

// ── #4837: a list-item continuation after **Requirements:** must not fold a ────
// foreign phase's REQ-ID into the citation scan. This is the real-world
// corruption #4837 reported: extractPhaseFieldMultiline's #4826 continuation
// scan had no list-item stop condition, so a `- Deferred to Phase 2: AUTH-03`
// bullet directly under Phase 1's **Requirements:** field was folded into
// Phase 1's citation scan and phase.complete silently ticked AUTH-03 (Phase
// 2's own requirement) as done. End-to-end through the real `phase complete`
// CLI path — not a unit test on the extractor alone — because the corruption
// happens in `src/phase.cts`'s consumer of extractPhaseFieldMultiline's
// output, not in the extractor's return value in isolation.
test('#4837: a list-item bullet after **Requirements:** must not complete another phase\'s requirement', () => {
  const tmpDir = createTempProject();
  try {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] Phase 1: Auth

### Phase 1: Auth
**Goal:** User authentication
**Requirements:** AUTH-01, AUTH-02
- Deferred to Phase 2: AUTH-03
**Plans:** 1 plans

### Phase 2: API
**Goal:** Build API
**Requirements:** API-01
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements

## v1 Requirements

### Authentication

- [ ] **AUTH-01**: User can sign up with email
- [ ] **AUTH-02**: User can log in
- [ ] **AUTH-03**: User can reset password

### API

- [ ] **API-01**: REST endpoints

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| AUTH-01 | Phase 1 | Pending |
| AUTH-02 | Phase 1 | Pending |
| AUTH-03 | Phase 2 | Pending |
| API-01 | Phase 2 | Pending |
`
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** Auth\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-auth');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-api'), { recursive: true });

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `#4837 FAILED (fixture invariant): phase complete command failed: ${result.error}`);

    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');

    // Phase 1's own requirements are ticked (fixture invariant — the scan
    // still works for the real citations).
    assert.ok(req.includes('- [x] **AUTH-01**'), '#4837 FAILED (fixture invariant): AUTH-01 checkbox should be checked');
    assert.ok(req.includes('- [x] **AUTH-02**'), '#4837 FAILED (fixture invariant): AUTH-02 checkbox should be checked');

    // The discriminator: AUTH-03 is Phase 2's requirement, only mentioned in
    // the bullet BELOW Phase 1's Requirements field. It must remain untouched.
    assert.ok(
      req.includes('- [ ] **AUTH-03**'),
      `#4837 FAILED: AUTH-03 belongs to Phase 2 and must remain unchecked — the list-item bullet ` +
      `under Phase 1's Requirements field must not have been folded into the citation scan.\n${req}`,
    );
    assert.ok(req.includes('- [ ] **API-01**'), 'API-01 should remain unchecked');

    assert.ok(
      req.includes('| AUTH-03 | Phase 2 | Pending |'),
      `#4837 FAILED: AUTH-03's Traceability row must stay Pending — the citation scan bled a foreign phase's ` +
      `REQ-ID out of a list-item continuation.\n${req}`,
    );
    assert.ok(req.includes('| API-01 | Phase 2 | Pending |'), 'API-01 should remain Pending');
  } finally {
    cleanup(tmpDir);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Regressions: issue #3697 — the `**Requirements**:` tokenizer UNDER-selects
// silently. #2339 fixed OVER-selection (the shape filter) and added the
// ghost-ID cross-check; neither covers an ID the tokenizer DROPPED. A spaced
// range (`RANGE-01 … RANGE-05`) survives the `[,\s]+` split as its two
// endpoints and marks only those; a tight range (`RANGE-01…05`) survives as one
// token, fails the anchored shape filter, and marks nothing. Both paths report
// success with `warnings: []`, because `ghostReqIds` is itself
// `citedReqIds.filter(...)` and so cannot see an ID that was never selected.
//
// The fix warns; it does not parse. The selected set is unchanged (range syntax
// stays unsupported), and the trigger is ID-SHAPED EVIDENCE only — the #2334 /
// #2339 over-warning on `None`, on the shipped `<!-- ... -->` template comment,
// and on parenthetical annotations must not return.
// ─────────────────────────────────────────────────────────────────────────────

const REQ_LINE_MISPARSE_RE = /could not be parsed as a comma-separated REQ-ID list/i;
// The AMBIGUOUS channel, added in round 3. A spaced separator between two
// selected, interior-implying REQ-IDs cannot be told from a range by any
// token-level rule, and every ID on such a line IS selected — so the warning
// discloses both readings instead of asserting a parse failure that did not
// happen. See `formatRequirementsLineWarning` in src/phase.cts.
const REQ_LINE_RANGE_READING_RE = /contains what reads as a range between two cited REQ-IDs/i;

function build3697RangeFixture(roadmapRequirementsLine) {
  return build2334GhostSurfaceFixture({
    reqBody: [
      '## Functional Requirements',
      '',
      '- [ ] **RANGE-01**: synthetic fixture requirement 1.',
      '- [ ] **RANGE-02**: synthetic fixture requirement 2.',
      '- [ ] **RANGE-03**: synthetic fixture requirement 3.',
      '- [ ] **RANGE-04**: synthetic fixture requirement 4.',
      '- [ ] **RANGE-05**: synthetic fixture requirement 5.',
    ],
    roadmapRequirementsLine,
    traceabilityRows: [
      '| RANGE-01 | Phase 01 | Pending |',
      '| RANGE-02 | Phase 01 | Pending |',
      '| RANGE-03 | Phase 01 | Pending |',
      '| RANGE-04 | Phase 01 | Pending |',
      '| RANGE-05 | Phase 01 | Pending |',
    ],
  });
}

const tickedReqIds = (reqContent) =>
  [...reqContent.matchAll(/-\s*\[x\]\s*\*\*(RANGE-\d+)\*\*/gi)].map((m) => m[1].toUpperCase());

describe('issue #3697: phase complete must warn when the Requirements line under-selects', () => {
  for (const [label, line] of [
    ['ellipsis', 'RANGE-01 … RANGE-05'],
    ['hyphen', 'RANGE-01 - RANGE-05'],
    ['worded', 'RANGE-01 through RANGE-05'],
    ['parenthesized operator', 'RANGE-01 (..) RANGE-05'],
  ]) {
    test(
      `#3697-1 (${label} spaced range): a range that survives the split as its two endpoints must warn — ` +
      'and the endpoint-only marking behavior itself is UNCHANGED',
      (t) => {
        const tmpDir = build3697RangeFixture(line);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => REQ_LINE_RANGE_READING_RE.test(w)),
          `#3697-1 FAILED (${label}): a spaced range marks ONLY its endpoints, so it must warn. ` +
          `Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
        assert.strictEqual(
          parsed.has_warnings, true,
          `#3697-1 FAILED (${label}): has_warnings must be true, got: ${JSON.stringify(parsed)}`,
        );
        // The warning must name what WAS selected, so the author can see the gap.
        assert.ok(
          warnings.some(
            (w) => REQ_LINE_RANGE_READING_RE.test(w) && /RANGE-01/.test(w) && /RANGE-05/.test(w),
          ),
          `#3697-1 FAILED (${label}): the warning must name the IDs actually selected ` +
          `(RANGE-01, RANGE-05), got: ${JSON.stringify(warnings)}`,
        );
        // Round 3 (review finding Major 3): nothing on this line was dropped —
        // both endpoints were selected — so the warning must NOT assert that
        // the line failed to parse. It offers the range reading and the
        // annotation reading and lets the author choose.
        assert.ok(
          !warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
          `#3697-1 FAILED (${label}): a spaced range drops nothing the tokenizer could have taken, ` +
          `so the misparse channel must stay silent, got: ${JSON.stringify(warnings)}`,
        );
        // Behavior guard: this is a warning, NOT range support. Exactly the two
        // endpoints stay ticked; the interior IDs are still not expanded.
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent).sort(), ['RANGE-01', 'RANGE-05'],
          `#3697-1 FAILED (${label}): the selected set must be UNCHANGED (endpoints only — ranges are ` +
          `deliberately not expanded).\nREQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }

  for (const [label, line] of [
    ['ellipsis', 'RANGE-01…05'],
    ['double-dot', 'RANGE-01..RANGE-05'],
  ]) {
    test(
      `#3697-2 (${label} tight range): a line that selects ZERO IDs while being non-empty and not TBD ` +
      'must warn, and must write nothing to the ledger',
      (t) => {
        const tmpDir = build3697RangeFixture(line);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
          `#3697-2 FAILED (${label}): a zero-selection line is completely inert and must warn. ` +
          `Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w) && /RANGE-01/.test(w)),
          `#3697-2 FAILED (${label}): the warning must name the unparsed ID-shaped text, ` +
          `got: ${JSON.stringify(warnings)}`,
        );
        assert.strictEqual(
          parsed.requirements_updated, false,
          `#3697-2 FAILED (${label}): nothing was selected, so requirements_updated must be false, ` +
          `got: ${JSON.stringify(parsed)}`,
        );
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent), [],
          `#3697-2 FAILED (${label}): no checkbox may be ticked.\nREQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }

  for (const [label, line] of [
    ['bare comma list', 'RANGE-01, RANGE-02, RANGE-03, RANGE-04, RANGE-05'],
    ['bracketed comma list', '[RANGE-01, RANGE-02, RANGE-03, RANGE-04, RANGE-05]'],
  ]) {
    test(
      `#3697-3 (control, ${label}): the canonical form must mark every ID and must not warn`,
      (t) => {
        const tmpDir = build3697RangeFixture(line);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        // Whole-channel assertion: the fixture registers every cited ID, so
        // there is NO legitimate warning here. Filtering by the current
        // phrase would let a re-worded over-warning slip through (review
        // claim 8) — assert actual silence, not absence of one wording.
        assert.deepStrictEqual(
          warnings, [],
          `#3697-3 FAILED (${label}): the canonical comma list must never warn, ` +
          `got: ${JSON.stringify(warnings)}`,
        );
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent).sort(),
          ['RANGE-01', 'RANGE-02', 'RANGE-03', 'RANGE-04', 'RANGE-05'],
          `#3697-3 FAILED (${label}): all five requirements must be ticked.\n` +
          `REQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }

  // The #2334/#2339 over-warning must not return. The trigger is ID-shaped
  // evidence — NOT "the line has residue after the selected IDs are removed",
  // which is exactly the check that once warned to register `<!--`, `brackets`,
  // `optional` and the literal word `None`.
  for (const [label, line] of [
    ['TBD placeholder', 'TBD'],
    ['literal None', 'None'],
    ['shipped template comment', '[RANGE-01, RANGE-02]  <!-- brackets optional, remove if unused -->'],
    ['parenthetical citation', 'RANGE-01, RANGE-02 (locked per ADR-7)'],
    // The next four are the false-positive classes a free-text detector
    // produced (the #2334/#2339 regression shape): a hyphen after the list is
    // an ANNOTATION separator, not a range operator, whenever what follows is
    // not itself a REQ-ID — and an ID-shaped citation on a correctly-parsed
    // line is a citation, not unparsed residue.
    ['numeric estimate annotation', 'RANGE-01, RANGE-02 - 3 points'],
    ['date annotation', 'RANGE-01, RANGE-02 - 2026-08-21 target'],
    ['em-dash citation with trailing period', 'RANGE-01, RANGE-02 — locked per ADR-7.'],
    ['nested parenthetical citations', 'RANGE-01, RANGE-02 (see (ADR-7), then ADR-8)'],
    // A hyphen between two ADJACENT selected IDs can drop nothing (there is no
    // interior), so it reads as an annotation separator, not a range.
    ['adjacent-ID annotation hyphen', 'RANGE-01, RANGE-02 - RANGE-03 deferred'],
    // Cross-prefix pairs around a separator are annotations, not ranges — real
    // ranges are same-prefix by nature.
    ['hyphen citation annotation', 'RANGE-01, RANGE-02 - (ADR-7)'],
    ['ellipsis-of-omission with citation', 'RANGE-01, RANGE-02 (...) (ADR-7)'],
    // Markdown emphasis around a placeholder must not defeat the placeholder
    // gate.
    ['bold placeholder with citation', '**None** (per ADR-7)'],
    // `LETTERS-\d+-\d+` is also a date: the bare-hyphen tight-range arm demands
    // a full ID on both sides precisely so this stays silent.
    ['date-like parenthetical annotation', 'RANGE-01 (target FY-2026-08)'],
    // A declared-empty line citing its rationale — zero selection with ID-shaped
    // text, but placeholder-led. The #2334 class R3 must not recreate.
    ['None with citation', 'None (per ADR-7)'],
    ['TBD with citation', 'TBD (see ADR-7)'],
  ]) {
    test(
      `#3697-4 (negative space, ${label}): must stay silent — the historical over-warning must not return`,
      (t) => {
        const tmpDir = build3697RangeFixture(line);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        // Whole-channel assertion, same rationale as #3697-3: every ID these
        // fixtures cite is registered, so nothing here may warn at all. A
        // phrase-filtered check pins wording, not silence (review claim 8).
        assert.deepStrictEqual(
          warnings, [],
          `#3697-4 FAILED (${label}): ${JSON.stringify(line)} must not produce ANY warning, ` +
          `got: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
      },
    );
  }

  // A range hidden INSIDE balanced parentheses is stripped by the token shave
  // and must still warn (review claim 2's first reproduction: the selector
  // sees only `RANGE-01`, and v1's scan saw nothing at all). Partial
  // selection: exactly RANGE-01 is ticked; the range token is reported as
  // unparsed; nothing is expanded.
  for (const [label5, line5] of [
    ['parenthesized', 'RANGE-01 (plus RANGE-02..RANGE-05)'],
    ['backticked', 'RANGE-01, `RANGE-02..RANGE-05`'],
    ['bold-wrapped', 'RANGE-01, **RANGE-02..RANGE-05**'],
    ['underscore-wrapped', 'RANGE-01, _RANGE-02..RANGE-05_'],
  ]) {
  test(
    `#3697-5 (${label5} tight range): a wrapped range must still warn and stay unexpanded`,
    (t) => {
      const tmpDir = build3697RangeFixture(line5);
      t.after(() => cleanup(tmpDir));
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      assert.ok(
        warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
        `#3697-5 FAILED (${label5}): the wrapped range selects only RANGE-01, so it must warn. ` +
        `Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
      );
      assert.ok(
        warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w) && /RANGE-02\.\.RANGE-05/.test(w)),
        `#3697-5 FAILED (${label5}): the warning must name the unparsed range token ` +
        `(RANGE-02..RANGE-05), got: ${JSON.stringify(warnings)}`,
      );
      const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
      assert.deepStrictEqual(
        tickedReqIds(reqContent), ['RANGE-01'],
        `#3697-5 FAILED (${label5}): exactly RANGE-01 must be ticked (no expansion, no extra writes).\n` +
        `REQUIREMENTS.md:\n${reqContent}`,
      );
    },
  );
  }

  // A valid prefix-agnostic ID that HAPPENS to start with a word operator
  // (`TORANGE-05` reads as `to` + `RANGE-05`) is an ID, not a glued range —
  // the glued-fragment rule is symbol-operator-only for exactly this reason.
  // The ID is unregistered in this fixture, so the pre-existing ghost-ID
  // warning legitimately fires; only the misparse channel must stay silent.
  test(
    '#3697-4b (word-operator-prefixed ID): a canonical list must not read as a glued range',
    (t) => {
      const tmpDir = build3697RangeFixture('RANGE-01, TORANGE-05');
      t.after(() => cleanup(tmpDir));
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      // Round 4 review Minor 1: this asserted only that the ASSERTIVE channel
      // stayed silent, so a regression routing the line into the AMBIGUOUS
      // channel would have passed. Whole-channel silence is not available here
      // — the pre-existing ghost-ID warning legitimately fires on the
      // unregistered `TORANGE-05` — so the precise assertion is that NO
      // Requirements-line warning of ANY kind was emitted. The machine code
      // added in this round is what makes that statable at all.
      assert.strictEqual(
        parsed.requirements_line_warning, undefined,
        `#3697-4b FAILED: "RANGE-01, TORANGE-05" is a comma list of two valid IDs and must not ` +
        `produce a Requirements-line warning in ANY channel, got kind ` +
        `${JSON.stringify(parsed.requirements_line_warning)} / ${JSON.stringify(warnings)}\n` +
        `Full output: ${output}`,
      );
    },
  );

  // ==========================================================================
  // #3697-14 — AC-1b / AC-4: zero selection on a non-placeholder line.
  //
  // The issue's narrow clause verbatim: "warn when `citedReqIds.length === 0`
  // while the raw capture is non-empty and not `TBD`". Before R3b these five
  // words selected nothing and stayed SILENT, while the CLI-TOOLS reference's
  // Requirements-line grammar section, the `placeholderLed` census comment and
  // the advice string all stated they warned — a claim written into three
  // artifacts and never executed once. (Named without spelling the doc's path:
  // the docs-guard exemption ratchet fingerprints literal docs/ references in
  // exempt test files, and this test reads no documentation.)
  // The asymmetry was the tell: `Deferred (see ADR-7)` warned (the citation
  // supplied ID-shaped residue) while bare `Deferred` did not.
  // ==========================================================================
  for (const [label14, line14] of [
    ['Deferred', 'Deferred'],
    ['N/A', 'N/A'],
    ['Pending', 'Pending'],
    ['TBA', 'TBA'],
    ['bare dash', '-'],
    // Prose with no ID-shaped token anywhere — the class R3's ID-shape gate
    // could never reach, whatever the wording.
    ['free prose', 'to be scoped after the spike'],
  ]) {
    test(
      `#3697-14 (zero selection, ${label14}): a non-empty, non-placeholder line that selects NO ` +
      'REQ-IDs must warn — #3697 AC-1b/AC-4',
      (t) => {
        const tmpDir = build3697RangeFixture(line14);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
          `#3697-14 FAILED (${label14}): ${JSON.stringify(line14)} is non-empty, is not a ` +
          `placeholder and selects zero REQ-IDs, so it must warn. ` +
          `Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
        // The warning must name the escape the author actually has, or it
        // reports a problem with no remedy.
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w) && /`TBD` or `None`/.test(w)),
          `#3697-14 FAILED (${label14}): the warning must name the TBD/None placeholder escape, ` +
          `got: ${JSON.stringify(warnings)}`,
        );
        // Selection behavior is UNCHANGED — this rule warns, it never invents IDs.
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent), [],
          `#3697-14 FAILED (${label14}): a zero-selection line must tick NOTHING.\n` +
          `REQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }

  // The placeholder gate is what holds the whole #2334 negative space silent
  // under R3b, so it is pinned in every spelling an author actually writes.
  // Whole-channel silence, same rationale as #3697-4: a phrase filter pins
  // wording, not silence.
  for (const [label14b, line14b] of [
    ['lowercase tbd', 'tbd'],
    ['lowercase none', 'none'],
    ['bold None only', '**None**'],
    ['backticked TBD', '`TBD`'],
    ['TBD with trailing note', 'TBD  <!-- pending scoping -->'],
  ]) {
    test(
      `#3697-14b (placeholder spelling, ${label14b}): the placeholder gate must hold R3b off`,
      (t) => {
        const tmpDir = build3697RangeFixture(line14b);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.deepStrictEqual(
          warnings, [],
          `#3697-14b FAILED (${label14b}): ${JSON.stringify(line14b)} is a declared-empty line and ` +
          `must produce NO warning at all, got: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
      },
    );
  }

  // R3b's `tokens.length > 0` guard. The tokenizer strips `<!-- ... -->`
  // BEFORE splitting, so a comment-only line yields no tokens and cannot
  // reach the rule — without this guard the shipped template's own comment
  // line would warn, which is #2334's opening move.
  test(
    '#3697-14c (comment-only line): a line whose only content is a template comment stays silent',
    (t) => {
      const tmpDir = build3697RangeFixture('<!-- fill in once the spike lands -->');
      t.after(() => cleanup(tmpDir));
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      assert.deepStrictEqual(
        warnings, [],
        `#3697-14c FAILED: a comment-only Requirements line has no content tokens and must not ` +
        `warn, got: ${JSON.stringify(warnings)}\nFull output: ${output}`,
      );
    },
  );

  // ==========================================================================
  // #3697-15 — AC-1a: a REQ-ID the selector dropped to a glued delimiter.
  //
  // `RANGE-01; RANGE-02` selects only RANGE-02 and marks only RANGE-02, with
  // `requirements_updated: true` — #3697's own half-success failure mode,
  // reached by one wrong delimiter, and silent before this rule.
  //
  // Round 4 review rated this Major rather than Blocker on the ground that it
  // is indistinguishable from a parenthesised citation (`(ADR-7)` shaves to a
  // bare ID too). At the RAW token level it is distinguishable: the shave
  // class differs, and -15b pins the citation half.
  // ==========================================================================
  for (const [label15, line15, expectTicked15, expectNamed15] of [
    ['semicolon', 'RANGE-01; RANGE-02', ['RANGE-02'], ['RANGE-01']],
    ['colon', 'RANGE-01: RANGE-02', ['RANGE-02'], ['RANGE-01']],
    // Every dropped ID is named, not just the first — the chain is what
    // catches a clause that reports only one and reads as complete.
    ['semicolon chain', 'RANGE-01; RANGE-02; RANGE-03', ['RANGE-03'], ['RANGE-01', 'RANGE-02']],
    // The drop can be the LAST id as easily as the first.
    ['trailing colon', 'RANGE-01, RANGE-02:', ['RANGE-01'], ['RANGE-02']],
  ]) {
    test(
      `#3697-15 (delimiter-dropped ID, ${label15}): an ID the selector dropped to a glued ` +
      '`;`/`:` must warn and be named — selection is UNCHANGED',
      (t) => {
        const tmpDir = build3697RangeFixture(line15);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
          `#3697-15 FAILED (${label15}): ${JSON.stringify(line15)} silently drops an ID, so it ` +
          `must warn. Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
        // Naming the dropped ID is the whole point — a warning that says
        // "something was dropped" without saying WHAT is not actionable.
        const expectedClause15 =
          `${expectNamed15.join(', ')} ${expectNamed15.length === 1 ? 'was' : 'were'} NOT selected`;
        assert.ok(
          warnings.some((w) => w.includes(expectedClause15)),
          `#3697-15 FAILED (${label15}): the warning must name EVERY dropped ID — expected the ` +
          `clause ${JSON.stringify(expectedClause15)}, got: ${JSON.stringify(warnings)}`,
        );
        // The selector is untouched by this PR — the rule warns, it never
        // widens what gets marked.
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent), expectTicked15,
          `#3697-15 FAILED (${label15}): exactly ${JSON.stringify(expectTicked15)} must be ticked — ` +
          `the warning must not change the selection.\nREQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }

  // The rule's boundary, and the reason it is safe to ship. A delimiter glued
  // to an ID-shaped token INSIDE a parenthetical is a citation, not a dropped
  // requirement, and reporting it is the #2334 over-warning class. Whole
  // channel, because there is nothing on these lines to warn about at all.
  for (const [label15b, line15b] of [
    ['colon in citation', 'RANGE-01, RANGE-02 (see ADR-7: section 3)'],
    ['semicolon in citation', 'RANGE-01, RANGE-02 (see ADR-7; also ADR-9)'],
    ['nested colon note', 'RANGE-01, RANGE-02 (blocked: ADR-7: sec 3)'],
  ]) {
    test(
      `#3697-15b (citation boundary, ${label15b}): a delimiter inside a parenthetical is a ` +
      'citation, not a dropped requirement',
      (t) => {
        const tmpDir = build3697RangeFixture(line15b);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.deepStrictEqual(
          warnings, [],
          `#3697-15b FAILED (${label15b}): ${JSON.stringify(line15b)} is a correctly-parsed comma ` +
          `list carrying a citation and must produce NO warning, got: ${JSON.stringify(warnings)}\n` +
          `Full output: ${output}`,
        );
      },
    );
  }

  // ==========================================================================
  // #3697-16 — the warning's machine kind reaches the JSON output (round 4
  // review Major 3).
  //
  // `warnings[]` stays a string[] — it is a documented output field rendered by
  // execute-phase.md, so re-typing its elements would break a shipped
  // contract. The kind is emitted as its own additive field, and THAT is what
  // a consumer and a test key on. Rewording a message must not silently
  // un-assert anything.
  // ==========================================================================
  for (const [label16, line16, expectCode16] of [
    ['assertive / misparse', 'RANGE-01..RANGE-05', 'req-line-misparse'],
    ['ambiguous / range reading', 'RANGE-01 … RANGE-05', 'req-line-range-reading'],
    ['zero selection', 'Deferred', 'req-line-misparse'],
    ['delimiter drop', 'RANGE-01; RANGE-02', 'req-line-misparse'],
  ]) {
    test(
      `#3697-16 (warning kind, ${label16}): the JSON result carries a stable machine code`,
      (t) => {
        const tmpDir = build3697RangeFixture(line16);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        assert.ok(
          parsed.requirements_line_warning,
          `#3697-16 FAILED (${label16}): a warning fired, so the result must carry ` +
          `requirements_line_warning.\nFull output: ${output}`,
        );
        assert.strictEqual(
          parsed.requirements_line_warning.code, expectCode16,
          `#3697-16 FAILED (${label16}): wrong kind for ${JSON.stringify(line16)}.\n` +
          `Full output: ${output}`,
        );
        // The prose channel is UNCHANGED — this field is additive, and a
        // consumer reading warnings[] must see exactly what it saw before.
        assert.ok(
          Array.isArray(parsed.warnings) && parsed.warnings.every((w) => typeof w === 'string'),
          `#3697-16 FAILED (${label16}): warnings[] must remain a string[]; ` +
          `got ${JSON.stringify(parsed.warnings)}`,
        );
      },
    );
  }

  // The absent half. A field that is present on every run carries no
  // information, and a consumer keying on its presence would be wrong forever.
  test(
    '#3697-16b (clean line): no warning kind is emitted when the line parses',
    (t) => {
      const tmpDir = build3697RangeFixture('RANGE-01, RANGE-02, RANGE-03, RANGE-04, RANGE-05');
      t.after(() => cleanup(tmpDir));
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      assert.strictEqual(
        parsed.requirements_line_warning, undefined,
        `#3697-16b FAILED: a clean Requirements line must emit no warning kind at all, got ` +
        `${JSON.stringify(parsed.requirements_line_warning)}\nFull output: ${output}`,
      );
    },
  );

  // ==========================================================================
  // #3697-17 — PARITY PIN against the SECOND parser of the same ROADMAP value.
  //
  // CLAUDE.md, KNOWN DEFECTS & ANTI-PATTERNS: "Generative Fix Divergence: when
  // sharing constants/arrays/parsers between parallel surfaces, add a parity
  // assertion test that fails if they diverge." Round 4 review Major 2.
  //
  // `normalizePhaseReqIds` (src/gap-checker.cts) parses the SAME
  // `**Requirements:**` value — its own docblock says callers "may pass the
  // roadmap value through verbatim". The two parsers do NOT agree today, and
  // this PR does not make them agree: `phase complete` writes a ledger, gap
  // analysis reports coverage, and unifying them would change what
  // `phase complete` MARKS, which is the one invariant this PR holds fixed.
  //
  // So this is the pin, not the fix: every axis of disagreement is asserted
  // explicitly, in BOTH directions, so drift on either side fails here rather
  // than silently widening. The consequence is already user-visible — see
  // -17b — and the pin is what makes it a known quantity instead of a slow
  // leak.
  // ==========================================================================
  const { normalizePhaseReqIds } = require('../gsd-core/bin/lib/gap-checker.cjs');
  const phaseSelects = (line) => analyzeRequirementsLine(line).citedReqIds;

  for (const [axis, line17, expectPhase, expectGap, why] of [
    [
      'ranges',
      'RANGE-01..RANGE-05',
      [],
      ['RANGE-01', 'RANGE-02', 'RANGE-03', 'RANGE-04', 'RANGE-05'],
      'DELIBERATE: #3697 explicitly declines range expansion ("I am not asking for range syntax ' +
      'to be supported"); gap analysis expanded ranges under #1269. This PR warns on the shape ' +
      'rather than adopting it.',
    ],
    [
      'placeholder vocabulary',
      'None (per ADR-7)',
      [],
      ['ADR-7'],
      'DIVERGENT: phase complete reads the LEAD token, so a declared-empty line citing its ' +
      'rationale is empty. gap-checker strips parentheses first, so the whole value is no longer ' +
      'the bare placeholder and the citation survives its ID-shape filter as a requirement.',
    ],
    [
      'parentheses',
      '(REQ-02)',
      [],
      ['REQ-02'],
      'DIVERGENT: the selector strips square brackets only; gap-checker strips quotes, brackets ' +
      'AND parentheses.',
    ],
    [
      'ID shape',
      'REQ-01a',
      [],
      ['REQ-01a'],
      'DIVERGENT: the selector requires the token to END in digits; PHASE_REQ_ID_SHAPE_RE is ' +
      'wider and admits a trailing suffix.',
    ],
    [
      'the canonical form',
      'REQ-01, REQ-02',
      ['REQ-01', 'REQ-02'],
      ['REQ-01', 'REQ-02'],
      'AGREEMENT: on the shipped template form the two parsers agree exactly, which is what ' +
      'makes the divergences above a boundary rather than chaos.',
    ],
  ]) {
    test(`#3697-17 (parser parity, ${axis}): the divergence is pinned in both directions`, () => {
      assert.deepStrictEqual(
        phaseSelects(line17), expectPhase,
        `#3697-17 FAILED (${axis}): phase complete's selection drifted for ${JSON.stringify(line17)}.\n${why}`,
      );
      assert.deepStrictEqual(
        normalizePhaseReqIds(line17), expectGap,
        `#3697-17 FAILED (${axis}): gap-checker's normalization drifted for ${JSON.stringify(line17)}.\n${why}`,
      );
    });
  }

  // The consequence, made concrete. This is what the divergence COSTS a user,
  // and it is the reason the pin above is worth its cost: on one line, two
  // commands report contradictory scopes, and this PR is what makes the
  // contradiction visible by finally giving `phase complete` a voice.
  test(
    '#3697-17b (user-visible contradiction): a range line reports five requirements to gap ' +
    'analysis and zero to phase complete',
    () => {
      const line = 'RANGE-01..RANGE-05';
      const a = analyzeRequirementsLine(line);
      assert.deepStrictEqual(a.citedReqIds, [], '#3697-17b: phase complete selects nothing');
      assert.strictEqual(a.warn, true, '#3697-17b: and now says so, rather than failing silently');
      assert.strictEqual(
        normalizePhaseReqIds(line).length, 5,
        '#3697-17b: while gap analysis reports five requirements in scope for the same line',
      );
    },
  );

  // ==========================================================================
  // #3697-18 — the skipped-text rider must not tell the author to check
  // whether a DATE is a requirement (round 4 review Minor 2).
  //
  // This round first answered it with a FILTER, and the pre-push review's
  // continuation broke that in both directions: `API-2-01` is a legal
  // requirement id (gap-checker's parseRequirements accepts it) so the filter
  // hid a real drop, while `FY-26-08` and `FY-2026-08-15` leaked through. No
  // regex separates a date from a sub-numbered id — they are the same shape,
  // which is exactly why the strict-dash range rule refuses to act on it.
  //
  // So the rider DISCLOSES instead of adjudicating: it names the token and
  // says why it may not be a requirement. Same move the two warning voices
  // already make about an ambiguous separator.
  // ==========================================================================
  for (const [label18, line18, expectNamed18] of [
    ['date beside a dotted range', 'RANGE-01 .. RANGE-05 (target FY-2026-08)', 'FY-2026-08'],
    ['multi-segment date', 'RANGE-01 .. RANGE-05 (target FY-2026-08-15)', 'FY-2026-08-15'],
    ['short-year date', 'RANGE-01 … RANGE-05 due FY-26-08', 'FY-26-08'],
    ['sub-numbered requirement', 'RANGE-01 .. RANGE-05, API-2-01', 'API-2-01'],
    ['four-digit sub-number', 'RANGE-01 .. RANGE-05, API-2026-08', 'API-2026-08'],
  ]) {
    test(
      `#3697-18 (ambiguous numeric shape, ${label18}): named, and qualified rather than adjudicated`,
      () => {
        const a = analyzeRequirementsLine(line18);
        const w = reqLineText(formatRequirementsLineWarning('1', line18, a));
        assert.ok(w, `#3697-18 (${label18}): the range rule fired, so the line warns`);
        // NAMED — suppressing it hid a genuinely dropped requirement.
        assert.ok(
          w.includes(expectNamed18),
          `#3697-18 FAILED (${label18}): ${expectNamed18} must be named — a filter here hid a real ` +
          `dropped requirement: ${w}`,
        );
        // QUALIFIED — the author is told why it may not be a requirement,
        // instead of the warning deciding for them in either direction.
        assert.match(
          w,
          /may equally be a date or a sub-numbered id/i,
          `#3697-18 FAILED (${label18}): the shape is undecidable and the rider must say so: ${w}`,
        );
      },
    );
  }

  // The other half: an UNAMBIGUOUS dropped id is named with no hedge attached.
  test('#3697-18b (unambiguous skip): a plain dropped REQ-ID is named without the date caveat', () => {
    const line = 'REQ-01, (REQ-02), REQ-03 — REQ-05';
    const a = analyzeRequirementsLine(line);
    const w = reqLineText(formatRequirementsLineWarning('1', line, a));
    assert.match(
      w, /ID-shaped text on the line that was NOT selected: REQ-02/i,
      `#3697-18b FAILED: REQ-02 is a real skipped ID and must be named: ${w}`,
    );
    assert.doesNotMatch(
      w, /may equally be a date/i,
      `#3697-18b FAILED: REQ-02 is not the ambiguous shape and must carry no caveat: ${w}`,
    );
  });

  // ==========================================================================
  // #3697-19 — findings from this round's OWN pre-push adversarial review.
  //
  // Four claims this round made were driven and refuted before the push. Each
  // is pinned here, because every one of them was a shape the author had not
  // probed — the rules were correct across the probe set and wrong just
  // outside it.
  // ==========================================================================

  // (1) An INVISIBLE line is an empty line. A lone U+200B carried a token to
  // the parser while reading as empty to the author, so R3b warned and nothing
  // on screen explained why.
  for (const [label19, line19] of [
    ['zero-width space', '\u200B'],
    ['two zero-width spaces', '\u200B\u200B'],
    ['word joiner', '\u2060'],
    ['BOM', '\uFEFF'],
    // All four below were driven by the pre-push review's continuation against
    // a strip set that covered only the first four.
    ['soft hyphen', '\u00AD'],
    ['left-to-right mark', '\u200E'],
    ['left-to-right isolate', '\u2066'],
    ['variation selector 16', '\uFE0F'],
  ]) {
    test(`#3697-19 (invisible content, ${label19}): a line the author cannot see is not content`, () => {
      const a = analyzeRequirementsLine(line19);
      assert.strictEqual(
        a.warn, false,
        `#3697-19 FAILED (${label19}): an invisible-only line must not warn — no author could act on it`,
      );
    });
  }

  // A zero-width character INSIDE an otherwise valid line must be stripped, not
  // treated as a delimiter: splitting on it would fabricate two fragments from
  // one ID and invent a drop that never happened.
  // An invisible INSIDE a token breaks it for the SELECTOR, so the id is
  // genuinely not marked — #3697's own defect, in its most undetectable form.
  //
  // The first cut of this fix stripped invisibles from the detector wholesale
  // and made exactly this case go SILENT, and the test written for it asserted
  // the tokens and the empty R4 result while never asserting `warn` — it
  // DOCUMENTED the bug instead of catching it. That omission was the pre-push
  // review's `MISSED:` finding. The assertion below is the one that was absent.
  for (const [label19b, line19b] of [
    ['zero-width space', 'REQ-01\u200B, REQ-02'],
    ['soft hyphen', 'REQ-01\u00AD, REQ-02'],
    ['zero-width joiner', 'REQ-01\u200D, REQ-02'],
  ]) {
    test(`#3697-19b (embedded invisible, ${label19b}): an unmarkable id must never be silent`, () => {
      const a = analyzeRequirementsLine(line19b);
      assert.deepStrictEqual(
        a.citedReqIds, ['REQ-02'],
        `#3697-19b (${label19b}): the selector really does drop REQ-01 — selection is unchanged by this round`,
      );
      assert.strictEqual(
        a.warn, true,
        `#3697-19b FAILED (${label19b}): an id dropped to an INVISIBLE character is the least ` +
        `detectable form of #3697's own defect and must not stay silent`,
      );
      assert.deepStrictEqual(
        a.delimiterDroppedIds, ['REQ-01'],
        `#3697-19b (${label19b}): and it must be NAMED — the author cannot see the character`,
      );
    });
  }

  // (2) R4's false positive. A BARE citation carrying a colon is the same shave
  // class as a real delimiter drop, and the parenthetical test does not reach
  // it. Same-prefix agreement with a SELECTED id is what separates them.
  for (const [label19c, line19c] of [
    ['bare citation', 'REQ-01, see ADR-7: section 3'],
    ['bare citation, no verb', 'REQ-01, ADR-7: section 3'],
    ['parenthesised citation', 'RANGE-01, RANGE-02 (see ADR-7: sec 3)'],
  ]) {
    test(`#3697-19c (citation boundary, ${label19c}): a foreign-prefix citation is not a dropped requirement`, () => {
      const a = analyzeRequirementsLine(line19c);
      assert.deepStrictEqual(
        a.delimiterDroppedIds, [],
        `#3697-19c FAILED (${label19c}): ${JSON.stringify(line19c)} cites a foreign prefix; ` +
        `reporting it is the #2334 over-warning class`,
      );
    });
  }

  // (3) R4's false negative, on the DOCUMENTED form. The selector strips square
  // brackets; R4's raw scanner did not, so the bracket spelling the template
  // recommends silently dropped an ID with no warning at all.
  for (const [label19d, line19d, expectDropped19] of [
    ['bracketed semicolon', '[REQ-01; REQ-02]', ['REQ-01']],
    ['bracketed colon', '[REQ-01, REQ-02: login]', ['REQ-02']],
    // A trailing-only regex missed every one of these; they are one class
    // (decoration on a token the selector then could not take), so they take
    // one rule rather than four patches.
    ['leading semicolon', 'REQ-01 ;REQ-02', ['REQ-02']],
    ['leading colon', 'REQ-01 :REQ-02', ['REQ-02']],
    ['bold-wrapped', '**REQ-01;** REQ-02', ['REQ-01']],
    ['backtick-wrapped', '`REQ-01;` REQ-02', ['REQ-01']],
  ]) {
    test(`#3697-19d (bracket form, ${label19d}): the documented spelling must not defeat R4`, () => {
      const a = analyzeRequirementsLine(line19d);
      assert.deepStrictEqual(
        a.delimiterDroppedIds, expectDropped19,
        `#3697-19d FAILED (${label19d}): square brackets are the documented form and must be ` +
        `stripped for R4 exactly as the selector strips them`,
      );
      assert.strictEqual(a.warn, true, `#3697-19d FAILED (${label19d}): and the line must warn`);
    });
  }

  // (4) The rider filter suppressed a REGISTERED requirement. `API-2-01` is a
  // legal requirement id — gap-checker's own parseRequirements accepts it — so
  // only a DATE shape (four-digit year segment) may be filtered.
  // The residual the same-prefix gate BUYS its safety with, pinned so it is a
  // known quantity rather than a surprise. A genuinely dropped id whose prefix
  // appears on no selected id stays silent — the same trade the strict-dash
  // rule takes: under-report a rare shape rather than over-report a common one.
  // EMPHASIS ALONE IS NOT EVIDENCE, and this pins the boundary in both
  // directions. An earlier cut of this round fired on any wrapper, which made
  // `REQ-01, see **REQ-7** for context` warn about a citation — the #2334
  // class again. Nothing separates that from `**REQ-01**, REQ-02` meaning to
  // list one, so R4 requires the positive signal: a glued `;`/`:` (a list
  // separator was intended) or an invisible (the token is corrupted; no author
  // types one on purpose). Markdown styling is authorial and is left to the
  // skipped-text rider, which names the id without asserting a drop.
  for (const [label19h, line19h] of [
    ['emphasised citation', 'REQ-01, see **REQ-7** for context'],
    ['backticked citation', 'REQ-01, see `REQ-7` for context'],
    ['emphasis with no delimiter', '**REQ-01**, REQ-02'],
    // The delimiter's POSITION is the rule. Outside the styling it is sentence
    // punctuation, and an earlier cut of this round fired on exactly this —
    // `see **REQ-7**; next topic` was reported as a dropped requirement.
    ['punctuated emphasised citation', 'REQ-01, see **REQ-7**; next topic'],
    ['punctuated backticked citation', 'REQ-01, see `REQ-7`; next'],
    ['delimiter outside the wrapper', '**REQ-01**; REQ-02'],
  ]) {
    test(`#3697-19h (styling is not evidence, ${label19h}): a wrapper alone must not fire R4`, () => {
      const a = analyzeRequirementsLine(line19h);
      assert.deepStrictEqual(
        a.delimiterDroppedIds, [],
        `#3697-19h FAILED (${label19h}): markdown styling carries no list-separator intent, so ` +
        `claiming a drop here is the #2334 over-warning class`,
      );
    });
  }

  // An invisible attached to the range OPERATOR, not to an id. The regression
  // tests covered invisibles inside ids and not this, and that gap is exactly
  // what let a fix for one direction break the other — the pre-push review's
  // own MISSED finding.
  for (const [label19i, line19i] of [
    ['invisible around a dotted operator', 'REQ-01 \u200B..\u200B REQ-05'],
    ['invisible before a glued dash', 'REQ-01 \u200B-REQ-05'],
  ]) {
    test(`#3697-19i (invisible on the operator, ${label19i}): the operator is still an operator`, () => {
      assert.strictEqual(
        analyzeRequirementsLine(line19i).warn, true,
        `#3697-19i FAILED (${label19i}): an invisible beside the range operator must not hide it`,
      );
    });
  }

  // An UNBALANCED parenthesis is a typo, not a citation, and must not confer
  // citation immunity on the rest of the line. A running-depth counter let one
  // stay open to end-of-line and swallow every real drop after it.
  for (const [label19j, line19j, expectDropped19j] of [
    ['unclosed open paren', 'REQ-01, (note REQ-02; REQ-03', ['REQ-02']],
    ['stray close paren', 'REQ-01, REQ-02; REQ-03)', ['REQ-02']],
    // A matched span sharing a whitespace token with an id OUTSIDE it. The
    // first cut promoted the whole token to immune because it CONTAINED a
    // matched character, so the drop next to the citation went silent — the
    // pre-push review's last MISSED finding, which named exactly the control
    // these two rows add.
    ['citation glued after the drop', 'REQ-01, REQ-02;(note) REQ-03', ['REQ-02']],
    ['citation glued before the drop', 'REQ-01, (note)REQ-02; REQ-03', ['REQ-02']],
  ]) {
    test(`#3697-19j (unbalanced parens, ${label19j}): only a MATCHED span is a citation`, () => {
      const a = analyzeRequirementsLine(line19j);
      assert.deepStrictEqual(
        a.delimiterDroppedIds, expectDropped19j,
        `#3697-19j FAILED (${label19j}): an unmatched paren must not swallow the rest of the line`,
      );
    });
  }

  // And the matched forms still are citations.
  for (const [label19k, line19k] of [
    ['matched span', 'REQ-01, (see ADR-7: sec 3)'],
    ['nested matched spans', 'RANGE-01, RANGE-02 (see (ADR-7), then ADR-8)'],
  ]) {
    test(`#3697-19k (matched parens, ${label19k}): a real citation is still immune`, () => {
      assert.deepStrictEqual(
        analyzeRequirementsLine(line19k).delimiterDroppedIds, [],
        `#3697-19k FAILED (${label19k}): a matched parenthetical is a citation`,
      );
    });
  }

  test('#3697-19f (declared blind spot): a dropped id with an unshared prefix stays silent', () => {
    const a = analyzeRequirementsLine('REQ-01, FOO-02: x');
    assert.deepStrictEqual(a.citedReqIds, ['REQ-01'], '#3697-19f: FOO-02 really is dropped');
    assert.deepStrictEqual(
      a.delimiterDroppedIds, [],
      '#3697-19f: and R4 deliberately does not claim it — textually identical to a foreign citation',
    );
  });

  // Round 5 body claim-audit, MISSED item 1. A DEMONSTRATED R4 drop and an
  // over-cap token on the same line: the over-cap voice's whole claim is that
  // nothing could be checked, which is false the moment R4 has named an id.
  // Before the fix `REQ-01, REQ-02: <2049 chars>` reported req-line-unverified
  // and never mentioned REQ-02 — the actionable finding masked by the token
  // beside it. Same exclusion, same reason, as rangeReadingOnly's.
  test('#3697-19l (over-cap beside a drop): a demonstrated drop outranks the unverified voice', () => {
    // 2049 = the 2048 cap + 1, written as a literal and asserted, in the same
    // style as the #3697-B1/-B2 boundary fixtures below.
    const overCap = 'x'.repeat(2049);
    assert.strictEqual(overCap.length, 2049, '#3697-19l fixture must be one past the cap');
    const line = `REQ-01, REQ-02: ${overCap}`;
    const a = analyzeRequirementsLine(line);
    assert.deepStrictEqual(a.delimiterDroppedIds, ['REQ-02'], '#3697-19l: R4 does name the drop');
    assert.ok(a.oversizedTokens.length > 0, '#3697-19l: and the over-cap token is present');
    const w = formatRequirementsLineWarning('1', line, a);
    assert.strictEqual(
      reqLineCode(w), REQ_LINE_WARNING_CODE.misparse,
      '#3697-19l: a line with a demonstrated drop is a misparse, not an unverified line',
    );
    assert.match(
      reqLineText(w), /is glued to the ID/,
      '#3697-19l: and the drop diagnosis must survive — it is the only actionable part',
    );
    assert.match(
      reqLineText(w), /exceed the 2048-character scan limit/,
      '#3697-19l: while the over-cap disclosure is still carried, not traded away',
    );
  });

  test('#3697-19p (over-cap beside a CLEAN range): the cap outranks the ambiguous voice', () => {
    // The twin of #3697-19l on the other side of the boundary. There, a
    // DEMONSTRATED drop outranks the unverified voice; here nothing was
    // demonstrated, so the cap does — and what must not happen is the line
    // reading as clean. `req-line-range-reading` is documented (in its own code
    // comment and in CONTEXT.md's PHASE.REQ-LINE.SEAM.kinds predicate) to mean
    // nothing was dropped, and this line carries a token no rule ever examined.
    // Round 7 review, Minor 1.
    const overCap = 'x'.repeat(2049);
    assert.strictEqual(overCap.length, 2049, '#3697-19p fixture must be one past the cap');
    const line = `RANGE-01 - RANGE-05, ${overCap}`;
    const a = analyzeRequirementsLine(line);
    // The range half is genuinely clean: R2 fired, both endpoints were taken.
    assert.deepStrictEqual(
      a.citedReqIds, ['RANGE-01', 'RANGE-05'],
      '#3697-19p: both endpoints really are selected — this is the CLEAN range shape',
    );
    assert.ok(a.hasSpacedRange, '#3697-19p: and R2 really did fire');
    assert.strictEqual(a.delimiterDroppedIds.length, 0, '#3697-19p: nothing was demonstrably dropped');
    assert.ok(a.oversizedTokens.length > 0, '#3697-19p: while an over-cap token is present');
    // The predicate itself, pinned: the ambiguous voice must stand down.
    assert.strictEqual(
      a.rangeReadingOnly, false,
      '#3697-19p: the ambiguous voice claims nothing was dropped — it may not speak over an unexamined token',
    );
    const w = formatRequirementsLineWarning('1', line, a);
    assert.strictEqual(
      reqLineCode(w), REQ_LINE_WARNING_CODE.unverified,
      '#3697-19p: an unexamined token makes the line UNVERIFIED, not clean',
    );
    // And specifically NOT the assertive voice: nothing on this line failed to
    // parse, so `misparse` would be the #2334 over-warning class returning
    // through the fix for its own false-clean.
    assert.notStrictEqual(
      reqLineCode(w), REQ_LINE_WARNING_CODE.misparse,
      '#3697-19p: nothing demonstrably failed to parse — asserting a misparse here is the #2334 class',
    );
    assert.match(
      reqLineText(w), /exceed the 2048-character scan limit/,
      '#3697-19p: and the cap is named, so the reader knows what was not looked at',
    );
  });

  test('#3697-19q (control for -19p): the same range WITHOUT an over-cap token still reads as a range', () => {
    // Negative control. -19p must not be satisfiable by routing every spaced
    // range to `unverified`; the ambiguous voice is still correct when there
    // is nothing unexamined on the line.
    const line = 'RANGE-01 - RANGE-05';
    const a = analyzeRequirementsLine(line);
    assert.strictEqual(a.oversizedTokens.length, 0, '#3697-19q: nothing over the cap here');
    assert.strictEqual(a.rangeReadingOnly, true, '#3697-19q: so the ambiguous voice is the right one');
    assert.strictEqual(
      reqLineCode(formatRequirementsLineWarning('1', line, a)), REQ_LINE_WARNING_CODE.rangeReading,
      '#3697-19q: unchanged by the -19p fix — a clean range is still a range reading',
    );
  });

  // DECLARED BLIND SPOTS, pinned so the docs and the code cannot drift apart
  // again — that drift IS the round 4 blocker. R4's trigger is a glued `;`/`:`
  // or an embedded invisible. Styling is TOLERATED around an id, never a
  // trigger on its own, so every line below silently drops an id. Each is
  // documented as silent in the CLI tools reference; if one of these ever
  // starts warning, that document is wrong and this test says so first.
  for (const [label19m, line19m, expectSel19m] of [
    ['bold', 'REQ-01, **REQ-02**', ['REQ-01']],
    ['quotes', 'REQ-01, "REQ-02"', ['REQ-01']],
    ['backticks', 'REQ-01, `REQ-02`', ['REQ-01']],
    ['underscore', 'REQ-01, _REQ-02_', ['REQ-01']],
    // The `**` sits BETWEEN the id and the `;`, so nothing is touching the id.
    ['styling between id and delimiter', 'REQ-01, **REQ-02**;', ['REQ-01']],
  ]) {
    test(`#3697-19m (declared blind spot, styling-only ${label19m}): silent, and documented as silent`, () => {
      const a = analyzeRequirementsLine(line19m);
      assert.deepStrictEqual(a.citedReqIds, expectSel19m, `#3697-19m (${label19m}): the id really is dropped`);
      assert.deepStrictEqual(a.delimiterDroppedIds, [], `#3697-19m (${label19m}): R4 does not claim it`);
      assert.strictEqual(a.warn, false, `#3697-19m (${label19m}): and the line is silent`);
    });
  }

  // The other half of the same boundary: only `;` and `:` are in the set.
  // Round 4's separator census concluded "exactly those two" because it swept
  // the ONE-SIDED form for `;`/`:` and only the bare and symmetric forms for
  // every other separator — different members tested in different shapes, so
  // the answer was forced. A fully crossed re-sweep (21 separators x 4
  // spellings = 84) found 34 silent under-selections, every one of them a
  // separator glued to exactly ONE of the two ids. Pinned here as the
  // documented COST, never asserted as coverage.
  for (const sep19n of ['/', '|', '&', '+', '.', '>', '\\', '；', '，', '؛']) {
    for (const [dir19n, line19n, keep19n] of [
      ['trailing', `REQ-01${sep19n} REQ-02`, 'REQ-02'],
      ['leading', `REQ-01 ${sep19n}REQ-02`, 'REQ-01'],
    ]) {
      test(`#3697-19n (declared blind spot, ${dir19n} "${sep19n}"): silent, and documented as silent`, () => {
        const a = analyzeRequirementsLine(line19n);
        assert.deepStrictEqual(
          a.citedReqIds, [keep19n],
          `#3697-19n (${dir19n} "${sep19n}"): exactly one id survives the selector`,
        );
        assert.deepStrictEqual(
          a.delimiterDroppedIds, [],
          `#3697-19n (${dir19n} "${sep19n}"): R4 does not reach it`,
        );
        assert.strictEqual(a.warn, false, `#3697-19n (${dir19n} "${sep19n}"): and the line is silent`);
      });
    }
  }

  // The grammar tolerances the documentation was corrected to state. These are
  // pre-existing selector behaviour, not new; the round 4 pre-push review
  // caught the DOCS asserting a stricter rule than the code enforces.
  for (const [label19g, line19g, expectSel19] of [
    ['whitespace-separated', 'REQ-01 REQ-02', ['REQ-01', 'REQ-02']],
    ['lowercase ids', 'req-01, req-02', ['req-01', 'req-02']],
  ]) {
    test(`#3697-19g (documented tolerance, ${label19g}): selected and silent, as the docs now say`, () => {
      const a = analyzeRequirementsLine(line19g);
      assert.deepStrictEqual(a.citedReqIds, expectSel19, `#3697-19g (${label19g}): both ids are selected`);
      assert.strictEqual(a.warn, false, `#3697-19g (${label19g}): and nothing warns about it`);
    });
  }

  // A HALF-SPACED range splits at the tokenizer before R1's own `\s*` can see
  // it: `RANGE-01 -RANGE-05` tokenizes as `RANGE-01`, `-RANGE-05` and selects
  // only the well-formed side. The glued-fragment rule must warn, and the
  // selection stays exactly what the tokenizer produced.
  for (const [label6, line6, expectTicked] of [
    ['leading-glue', 'RANGE-01 -RANGE-05', ['RANGE-01']],
    ['trailing-glue', 'RANGE-01- RANGE-05', ['RANGE-05']],
    // A word operator can glue only TRAILING (an ID must end in digits, so
    // `RANGE-01through` cannot be an ID — but `TORANGE-05` can, which is why
    // the leading arm is symbol-only).
    ['worded-glue', 'RANGE-01through RANGE-05', ['RANGE-05']],
    // The trailing shave must not eat a glued `..` as sentence punctuation.
    ['double-dot-glue', 'RANGE-01.. RANGE-05', ['RANGE-05']],
  ]) {
    test(
      `#3697-6 (${label6} half-spaced range): a range glued to one endpoint must warn — ` +
      'selection is unchanged',
      (t) => {
        const tmpDir = build3697RangeFixture(line6);
        t.after(() => cleanup(tmpDir));
        const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
        const parsed = JSON.parse(output);
        const warnings = parsed.warnings || [];
        assert.ok(
          warnings.some((w) => REQ_LINE_MISPARSE_RE.test(w)),
          `#3697-6 FAILED (${label6}): a half-spaced range under-selects, so it must warn. ` +
          `Got warnings: ${JSON.stringify(warnings)}\nFull output: ${output}`,
        );
        const reqContent = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
        assert.deepStrictEqual(
          tickedReqIds(reqContent), expectTicked,
          `#3697-6 FAILED (${label6}): exactly ${JSON.stringify(expectTicked)} must be ticked ` +
          `(no expansion).\nREQUIREMENTS.md:\n${reqContent}`,
        );
      },
    );
  }
});



// ─────────────────────────────────────────────────────────────────────────────
// #3697 round 3 — unit + property coverage of the EXTRACTED detector.
//
// The end-to-end block above drives the CLI, one subprocess per case. That is
// the right shape for wiring, and the wrong shape for the two rules round 3's
// review blocked on: `RULESET.TESTS.property-based-testing` wants a fast-check
// property over a parsing module (100+ runs), and
// `RULESET.TESTS.boundary-coverage.fixtures` wants limit-1 / limit / limit+1 on
// the 2048-char token cap. Both are expressible only against a callable
// surface, which is why `analyzeRequirementsLine` was extracted from
// `cmdPhaseComplete` in the same round.
// ─────────────────────────────────────────────────────────────────────────────

const {
  analyzeRequirementsLine,
  formatRequirementsLineWarning,
  REQ_LINE_WARNING_CODE,
} = require('../gsd-core/bin/lib/phase.cjs');

// Round 4 review Major 3: the formatter returns `{ code, message }`, so channel
// IDENTITY is asserted on the stable code and never on the English sentence.
// The two channel regexes below survive for the assertions where the
// USER-VISIBLE wording is itself the thing under test.
const reqLineText = (w) => (w === null ? null : w.message);
const reqLineCode = (w) => (w === null ? null : w.code);

describe('#3697 round 3: Requirements-line detector — properties (RULESET.TESTS.property-based-testing)', () => {
  // fc arbitraries for a well-formed REQ-ID. The shape is the selector's own:
  // `[A-Z][A-Z0-9]*-\d+`. Word range operators are excluded from the prefix
  // alphabet nowhere — deliberately: `TORANGE-05` IS a valid ID, and property
  // (a) asserting silence over it is what pins the #3697-4b behaviour
  // generatively rather than at one hand-picked example.
  const reqPrefix = fc
    .tuple(
      fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')),
      // fast-check v4 removed `fc.stringOf`; build the tail from an array so
      // the alphabet stays pinned to the selector's own `[A-Z0-9]` class.
      fc
        .array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('')), {
          minLength: 0,
          maxLength: 6,
        })
        .map((cs) => cs.join('')),
    )
    .map(([head, tail]) => head + tail);
  const reqNum = fc.integer({ min: 0, max: 9999 });
  const reqId = fc.tuple(reqPrefix, reqNum).map(([p, n]) => `${p}-${n}`);

  test(
    '#3697-P1 (soundness of silence): a canonical comma list of well-formed REQ-IDs NEVER warns, ' +
    'and selects exactly the IDs it lists',
    () => {
      fc.assert(
        fc.property(fc.array(reqId, { minLength: 1, maxLength: 8 }), (ids) => {
          const line = ids.join(', ');
          const a = analyzeRequirementsLine(line);
          // Domain invariant (boundary containment): the selected set IS the
          // written set — no over-selection (#2334) and no under-selection
          // (#3697) on the canonical form, whatever IDs it carries.
          assert.deepStrictEqual(a.citedReqIds, ids);
          assert.strictEqual(
            a.warn,
            false,
            `#3697-P1: canonical list ${JSON.stringify(line)} must not warn; got ${JSON.stringify(
              formatRequirementsLineWarning('1', line, a),
            )}`,
          );
        }),
        { numRuns: 300 },
      );
    },
  );

  test(
    '#3697-P2 (completeness): a same-prefix pair separated by a spaced range operator, with an ' +
    'interior between them, ALWAYS warns',
    // NOT a bug-finder: every operator below was already in the pre-round
    // operator set, so this property holds against the pre-round code too. An
    // earlier round-3 commit claimed otherwise; the review refuted it. It is a
    // regression guard over the spaced-range rule, which is what it is worth.
    () => {
      const ops = ['..', '...', '…', '—', '–', '-', 'to', 'thru', 'through'];
      fc.assert(
        fc.property(
          reqPrefix,
          fc.integer({ min: 0, max: 400 }),
          fc.integer({ min: 2, max: 400 }),
          fc.constantFrom(...ops),
          (prefix, lo, delta, op) => {
            const line = `${prefix}-${lo} ${op} ${prefix}-${lo + delta}`;
            const a = analyzeRequirementsLine(line);
            assert.strictEqual(
              a.warn,
              true,
              `#3697-P2: ${JSON.stringify(line)} implies a dropped interior and must warn`,
            );
          },
        ),
        { numRuns: 300 },
      );
    },
  );

  test(
    '#3697-P3 (the #2334 invariant): an ADJACENT same-prefix pair around a separator can drop ' +
    'nothing, so it never warns however it is annotated',
    () => {
      const ops = ['-', '—', '–', '..'];
      fc.assert(
        fc.property(
          reqPrefix,
          fc.integer({ min: 0, max: 4000 }),
          fc.integer({ min: 0, max: 1 }),
          fc.constantFrom(...ops),
          fc.constantFrom('deferred', 'blocked', 'per ADR-7', 'see notes', ''),
          (prefix, lo, delta, op, tail) => {
            const line = `${prefix}-${lo}, ${prefix}-${lo} ${op} ${prefix}-${lo + delta}${
              tail ? ' ' + tail : ''
            }`;
            const a = analyzeRequirementsLine(line);
            assert.strictEqual(
              a.warn,
              false,
              `#3697-P3: ${JSON.stringify(line)} has no interior to drop and must stay silent; got ` +
                JSON.stringify(formatRequirementsLineWarning('1', line, a)),
            );
          },
        ),
        { numRuns: 300 },
      );
    },
  );

  test(
    '#3697-P4 (totality + idempotency): the detector is total over arbitrary input and returns ' +
    'the same analysis every time',
    () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 300 }), (s) => {
          const a = analyzeRequirementsLine(s);
          const b = analyzeRequirementsLine(s);
          assert.strictEqual(typeof a.warn, 'boolean');
          assert.ok(Array.isArray(a.citedReqIds) && Array.isArray(a.tokens));
          assert.deepStrictEqual(a, b, '#3697-P4: analysis must be deterministic');
          const wr = formatRequirementsLineWarning('1', s, a);
          const w = reqLineText(wr);
          const wc = reqLineCode(wr);
          // Round 4 review Major 3: a message without a kind, or a kind that is
          // not in the declared vocabulary, is a channel no consumer can route
          // on. Held over ARBITRARY input, so a new channel added later cannot
          // ship without one.
          assert.strictEqual(
            wc === null,
            w === null,
            `#3697-P4: kind and message must appear together; got ${JSON.stringify(wr)}`,
          );
          if (wc !== null) {
            assert.ok(
              Object.values(REQ_LINE_WARNING_CODE).includes(wc),
              `#3697-P4: ${JSON.stringify(wc)} is not a declared warning kind`,
            );
          }
          // The formatter and the analysis must agree on whether there is
          // anything to say — a warn with no text, or text with no warn, is a
          // channel that can go silent or noisy on its own.
          assert.strictEqual(
            w === null,
            a.warn === false,
            `#3697-P4: warn=${a.warn} but message=${JSON.stringify(w)} for ${JSON.stringify(s)}`,
          );
        }),
        { numRuns: 500 },
      );
    },
  );

  test(
    '#3697-P5 (containment): every selected ID is REQ-ID-shaped and appears verbatim in the line',
    () => {
      // The first cut of this property drew from a bare `fc.string()` and was
      // VACUOUS — measured over 500 samples it produced max length 10 and ZERO
      // inputs containing a REQ-ID, so the loop body never executed a single
      // assertion. Found by the round's pre-push review. The generator now
      // interleaves real IDs with noise, and the property ASSERTS that it saw
      // some: a containment property that never contains anything is a green
      // test measuring nothing.
      let sawIds = 0;
      fc.assert(
        fc.property(
          fc.array(fc.oneof(reqId, fc.constantFrom('(', ')', '[', ']', ',', '—', '..', 'to', 'TBD', 'None', 'per', 'ADR-7')), {
            minLength: 1,
            maxLength: 12,
          }),
          (parts) => {
            const line = parts.join(' ');
            const cited = analyzeRequirementsLine(line).citedReqIds;
            if (cited.length > 0) sawIds += 1;
            for (const id of cited) {
              assert.match(id, /^[A-Z][A-Z0-9]*-\d+$/i, `#3697-P5: ${JSON.stringify(id)} is not ID-shaped`);
              assert.ok(line.includes(id), `#3697-P5: ${JSON.stringify(id)} is not present in the input`);
            }
          },
        ),
        { numRuns: 500 },
      );
      assert.ok(sawIds > 50, `#3697-P5 is VACUOUS: only ${sawIds}/500 generated lines selected any ID`);
    },
  );

  test(
    '#3697-P6 (totality over arbitrary text): the detector never throws on free-form input',
    () => {
      // What the old P5 generator was actually covering. Kept as its own
      // property, honestly labelled, rather than left masquerading as
      // containment coverage.
      fc.assert(
        fc.property(fc.string({ maxLength: 300, size: 'max' }), (str) => {
          const a = analyzeRequirementsLine(str);
          assert.strictEqual(typeof a.warn, 'boolean');
          formatRequirementsLineWarning('1', str, a);
        }),
        { numRuns: 500 },
      );
    },
  );
});

describe('#3697 round 3: the 2048-char token scan cap (RULESET.TESTS.boundary-coverage)', () => {
  // `REQ_TOKEN_SCAN_LIMIT` is a hard cap with NO reserve or safety constant
  // beside it, so clause (d) of RULESET.TESTS.boundary-coverage.fixtures — an
  // input pushed within reserve-distance of the limit — has no referent here.
  // (a)/(b)/(c) are the whole obligation, and they are exercised through BOTH
  // predicate families the cap now guards: the unanchored ID-substring scan
  // (R3) and the anchored range-token scan (R1, capped in round 3 per Nit 6).
  const inertOfLength = (n) => `REQ-01${'X'.repeat(n - 'REQ-01'.length)}`;
  const rangeTokenOfLength = (n) => {
    const suffix = '..RANGE-05';
    const digits = n - 'RANGE-'.length - suffix.length;
    return `RANGE-${'0'.repeat(digits - 1)}1${suffix}`;
  };

  // `expectClassified` is the PREDICATE's verdict, which is what the cap
  // governs. `warn` is deliberately NOT the boundary variable: past the cap the
  // token is unclassified, and unclassified is reported, never treated as
  // clean — asserting `warn === false` at limit+1 is precisely the silent
  // regression the round's pre-push review refuted (CLAIM 2).
  for (const [label, n, expectClassified] of [
    ['limit-1 (2047)', 2047, true],
    ['limit (2048)', 2048, true],
    ['limit+1 (2049)', 2049, false],
  ]) {
    test(`#3697-B1 (${label}): the UNANCHORED ID-substring scan is applied at and below the cap only`, () => {
      const tok = inertOfLength(n);
      assert.strictEqual(tok.length, n, `#3697-B1 fixture is ${tok.length} chars, expected ${n}`);
      const a = analyzeRequirementsLine(tok);
      assert.deepStrictEqual(a.citedReqIds, [], '#3697-B1: the padded token is not itself an ID');
      assert.strictEqual(
        a.inertIdShaped.length > 0,
        expectClassified,
        `#3697-B1 (${label}): inertIdShaped membership must be ${expectClassified} at length ${n}`,
      );
      assert.strictEqual(
        a.oversizedTokens.length > 0,
        !expectClassified,
        `#3697-B1 (${label}): past the cap the token must be recorded as unclassified`,
      );
      // Warns at every length — below the cap because a rule classified it,
      // above it because "not classified" is itself reportable.
      assert.strictEqual(a.warn, true, `#3697-B1 (${label}): unclassified is not clean`);
    });

    test(`#3697-B2 (${label}): the ANCHORED range-token scan takes the SAME cap (round-3 Nit 6)`, () => {
      const tok = rangeTokenOfLength(n);
      assert.strictEqual(tok.length, n, `#3697-B2 fixture is ${tok.length} chars, expected ${n}`);
      const a = analyzeRequirementsLine(tok);
      assert.strictEqual(
        a.rangeTokens.length > 0,
        expectClassified,
        `#3697-B2 (${label}): rangeTokens membership must be ${expectClassified} at length ${n}`,
      );
      assert.strictEqual(
        a.oversizedTokens.length > 0,
        !expectClassified,
        `#3697-B2 (${label}): past the cap the token must be recorded as unclassified`,
      );
      assert.strictEqual(a.warn, true, `#3697-B2 (${label}): unclassified is not clean`);
    });
  }
});

describe('#3697 round 3: the two warning channels', () => {
  // ── Major 3 ────────────────────────────────────────────────────────────────
  // An annotation separator between two NON-ADJACENT same-prefix IDs is
  // textually identical to a range, and no token-level rule separates them.
  // Before round 3 the detector resolved that ambiguity by assertion: it told
  // the author the line "could not be parsed" and to rewrite it, on a line
  // where every ID present HAD been selected and nothing had been dropped.
  // Going silent instead is not available — the range reading is equally live,
  // and silence is the #3697 defect itself. So the ambiguity is disclosed.
  for (const [label, line, expectSelected] of [
    ['em-dash', 'RANGE-01, RANGE-02 — RANGE-05 deferred', ['RANGE-01', 'RANGE-02', 'RANGE-05']],
    ['hyphen', 'RANGE-01, RANGE-02 - RANGE-05 deferred', ['RANGE-01', 'RANGE-02', 'RANGE-05']],
    ['bare range', 'RANGE-01 … RANGE-05', ['RANGE-01', 'RANGE-05']],
  ]) {
    test(
      `#3697-9 (${label}): a spaced separator warns through the AMBIGUOUS channel and must NOT ` +
      'claim the line failed to parse',
      () => {
        const a = analyzeRequirementsLine(line);
        assert.deepStrictEqual(
          a.citedReqIds,
          expectSelected,
          `#3697-9 (${label}): every ID written on the line must still be selected`,
        );
        assert.strictEqual(
          a.rangeReadingOnly,
          true,
          `#3697-9 (${label}): only the spaced-range rule fired and both endpoints were selected — ` +
          'that is why this channel exists',
        );
        const wr = formatRequirementsLineWarning('1', line, a);
        const w = reqLineText(wr);
        const wc = reqLineCode(wr);
        assert.ok(w, `#3697-9 (${label}): the range reading is live, so the line must still warn`);
        assert.strictEqual(
          wc,
          REQ_LINE_WARNING_CODE.rangeReading,
          `#3697-9 (${label}): wrong channel: ${wc} / ${w}`,
        );
        assert.notStrictEqual(
          wc,
          REQ_LINE_WARNING_CODE.misparse,
          `#3697-9 (${label}): nothing was dropped, so the warning must not assert a parse failure: ${w}`,
        );
        // Both readings must be offered — the author is the only one who can
        // resolve the ambiguity, and a warning that hides half of it is the
        // over-warning wearing better manners.
        assert.match(w, /annotation rather than a range/i, `#3697-9 (${label}): ${w}`);
        assert.match(w, /needs no change/i, `#3697-9 (${label}): ${w}`);
        // The soft voice speaks about the SEPARATOR, never about the whole
        // line: it has no basis for the latter (see #3697-9d).
        assert.doesNotMatch(
          w,
          /the line is already correct/i,
          `#3697-9 (${label}): the soft voice must not claim the whole line is correct: ${w}`,
        );
      },
    );
  }

  // The channel discriminator must be RULE-SCOPED, not line-global. Both of
  // these were misrouted by the first cut of the Major 3 fix, and the first is
  // the damaging direction: it puts the false "could not be parsed" claim back
  // on a correct line, which is the finding itself returning through a side
  // door.
  test(
    '#3697-9b (unrelated parenthetical citation): a citation elsewhere on the line must not flip ' +
    'the channel back to a misparse claim',
    () => {
      const line = 'RANGE-01, RANGE-02 — RANGE-05 deferred per (ADR-7)';
      const a = analyzeRequirementsLine(line);
      // `(ADR-7)` survives the selector's bracket strip and so is not selected —
      // but #3697-4 already pins a parenthetical citation as NOT unparsed
      // residue, and no rule fires on it. Only the rules that fired may speak.
      assert.strictEqual(a.rangeReadingOnly, true, '#3697-9b: R2 alone fired, on selected endpoints');
      const wr = formatRequirementsLineWarning('1', line, a);
      const w = reqLineText(wr);
      const wc = reqLineCode(wr);
      assert.strictEqual(wc, REQ_LINE_WARNING_CODE.rangeReading, `#3697-9b: wrong channel: ${wc} / ${w}`);
      assert.notStrictEqual(wc, REQ_LINE_WARNING_CODE.misparse, `#3697-9b: ${wc} / ${w}`);
    },
  );

  test(
    '#3697-9c (unselected endpoint): a spaced range whose own endpoint was never selected IS a ' +
    'drop, and takes the assertive channel',
    () => {
      const line = 'RANGE-01 (RANGE-02) — RANGE-05';
      const a = analyzeRequirementsLine(line);
      // The detector shaves brackets and the selector does not, so R2 fires on
      // a `RANGE-02` that was never selected. That is a genuine under-selection.
      assert.deepStrictEqual(a.citedReqIds, ['RANGE-01', 'RANGE-05'], '#3697-9c: RANGE-02 is not selected');
      assert.strictEqual(a.hasSpacedRange, true, '#3697-9c: R2 still fires');
      assert.strictEqual(a.rangeReadingOnly, false, '#3697-9c: an unselected endpoint is a drop');
      const wr = formatRequirementsLineWarning('1', line, a);
      const w = reqLineText(wr);
      const wc = reqLineCode(wr);
      assert.strictEqual(wc, REQ_LINE_WARNING_CODE.misparse, `#3697-9c: wrong channel: ${wc} / ${w}`);
    },
  );

  test(
    '#3697-9d (dropped ID elsewhere on the line): the soft voice must not claim the LINE is ' +
    'correct, and must name what the selector skipped',
    () => {
      // The pre-push review's CLAIM 1 counterexample. `(REQ-02)` survives the
      // selector's bracket strip and no rule fires on it, so the channel is
      // still the soft one — correctly, because `(ADR-7)` is the same shape and
      // routing on it puts the false misparse claim back on a citation. What
      // was wrong was the soft voice ASSERTING "the line is already correct and
      // nothing needs to change" over a line that dropped a requirement.
      const line = 'REQ-01, (REQ-02), REQ-03 — REQ-05';
      const a = analyzeRequirementsLine(line);
      assert.deepStrictEqual(a.citedReqIds, ['REQ-01', 'REQ-03', 'REQ-05'], '#3697-9d: REQ-02 is dropped');
      assert.strictEqual(a.rangeReadingOnly, true, '#3697-9d: R2 alone fired, on selected endpoints');
      assert.deepStrictEqual(a.unselectedIdShaped, ['REQ-02'], '#3697-9d: the skip is recorded as a fact');
      const wr = formatRequirementsLineWarning('1', line, a);
      const w = reqLineText(wr);
      const wc = reqLineCode(wr);
      assert.strictEqual(
        wc, REQ_LINE_WARNING_CODE.rangeReading,
        `#3697-9d: R2 alone fired on selected endpoints, so this is the range-reading kind: ${wc}`,
      );
      assert.doesNotMatch(w, /the line is already correct/i, `#3697-9d: ${w}`);
      assert.match(w, /ID-shaped text on the line that was NOT selected: REQ-02/i, `#3697-9d: ${w}`);
      assert.match(w, /check whether any of it is a requirement/i, `#3697-9d: ${w}`);
    },
  );

  test(
    '#3697-9e (over-cap token): a token past the scan limit is reported as UNCLASSIFIED, never ' +
    'silently dropped',
    () => {
      // The review's CLAIM 2. Round 3's first cut of the uniform cap made a
      // 2049-char range token silent — it warned before the round. The cap
      // bounds the WORK; it must not bound the warning.
      const suffix = '..RANGE-05';
      const big = `RANGE-${'0'.repeat(2049 - 'RANGE-'.length - suffix.length - 1)}1${suffix}`;
      assert.strictEqual(big.length, 2049, `#3697-9e fixture is ${big.length} chars, expected 2049`);
      const a = analyzeRequirementsLine(big);
      assert.strictEqual(a.rangeTokens.length, 0, '#3697-9e: past the cap, no predicate classifies it');
      assert.deepStrictEqual(a.oversizedTokens, [big], '#3697-9e: but it IS recorded as unclassified');
      assert.strictEqual(a.warn, true, '#3697-9e: and the line still warns');
      const wr = formatRequirementsLineWarning('1', big, a);
      const w = reqLineText(wr);
      const wc = reqLineCode(wr);
      assert.strictEqual(
        wc, REQ_LINE_WARNING_CODE.unverified,
        `#3697-9e: an unclassifiable line is the 'unverified' kind — the same seam CONTEXT.md ` +
        `already records for a truncated scan: ${wc}`,
      );
      assert.match(w, /could not be checked/i, `#3697-9e: ${w}`);
      assert.match(w, /2048-character scan limit/i, `#3697-9e: ${w}`);
      assert.match(w, /unverified/i, `#3697-9e: ${w}`);
    },
  );

  test('#3697-9f (cap uniformity): R2 and the glued rule cap their NEIGHBOURS, not just the operator', () => {
    // The first review's MISSED finding. Capping the operator alone left
    // `<over-cap ID> .. <over-cap ID>` running REQ_ID_SHAPE_RE and BigInt over
    // both neighbours unbounded.
    //
    // The endpoints must DIFFER by more than 1, or R2 could not fire even
    // uncapped and the fixture would prove nothing — the first cut of this test
    // used the same ID twice and was exactly that vacuous.
    const pad = '0'.repeat(2049 - 'RANGE-'.length - 1);
    const lo = `RANGE-${pad}1`;
    const hi = `RANGE-${pad}9`;
    assert.strictEqual(lo.length, 2049, `#3697-9f fixture is ${lo.length} chars, expected 2049`);
    assert.strictEqual(hi.length, 2049, `#3697-9f fixture is ${hi.length} chars, expected 2049`);
    const a = analyzeRequirementsLine(`${lo} .. ${hi}`);
    assert.strictEqual(a.hasSpacedRange, false, '#3697-9f: an over-cap endpoint must not be classified');
    assert.deepStrictEqual(a.citedReqIds, [lo, hi], '#3697-9f: both endpoints are selected');
    // Selected does NOT mean nothing was suppressed. The second continuation
    // review's CLAIM J/K: an earlier cut exempted every selector-accepted token
    // from `oversizedTokens`, so this line — which WARNED before the round,
    // when R2 was uncapped — went silent. Both endpoints are unexaminable and
    // sit either side of a range operator, so the line is reported unverified.
    assert.deepStrictEqual(a.oversizedTokens, [lo, hi], '#3697-9f: both endpoints are unexaminable');
    assert.strictEqual(a.warn, true, '#3697-9f: a suppressed classification is not clean');
  });

  test(
    '#3697-9j (over-cap exemption scope): a selected over-cap ID is exempt ONLY when nothing could ' +
    'have paired with it',
    () => {
      // The other half of CLAIM J/K. The exemption is what keeps #3697-9i
      // silent; it must not extend to a token whose neighbour could have formed
      // a range with it, because that is exactly where the cap suppressed a
      // rule rather than merely declining to classify a lone token.
      const big = `R-${'1'.repeat(2047)}`;
      assert.strictEqual(big.length, 2049, `#3697-9j fixture is ${big.length} chars, expected 2049`);
      // No neighbour that could pair -> exempt, silent.
      assert.strictEqual(analyzeRequirementsLine(`REQ-01, ${big}`).warn, false, '#3697-9j: no pairing neighbour');
      // A range operator beside it -> R2 was suppressed, so report.
      assert.strictEqual(analyzeRequirementsLine(`${big} .. REQ-05`).warn, true, '#3697-9j: operator neighbour');
      assert.strictEqual(analyzeRequirementsLine(`REQ-01 .. ${big}`).warn, true, '#3697-9j: operator neighbour');
    },
  );

  test(
    '#3697-9g (assertive voice): the skipped-text clause is on BOTH voices, and does not repeat ' +
    'what the rule-specific clause already named',
    () => {
      // The continuation review found the clause wired into the soft return
      // only, while the round claimed both. It also found the wording wrong:
      // square brackets ARE stripped by the selector, only parentheses are not.
      const line = 'REQ-01, (REQ-02), REQ-03..REQ-05';
      const wr = formatRequirementsLineWarning('1', line, analyzeRequirementsLine(line));
      const w = reqLineText(wr);
      const wc = reqLineCode(wr);
      assert.strictEqual(wc, REQ_LINE_WARNING_CODE.misparse, `#3697-9g: assertive voice expected: ${wc} / ${w}`);
      assert.match(w, /ID-shaped text on the line that was NOT selected: REQ-02/i, `#3697-9g: ${w}`);
      assert.match(w, /parentheses are not stripped, unlike square brackets/i, `#3697-9g: ${w}`);
      // `REQ-03..REQ-05` is already named by "Unparsed text"; naming it twice
      // is noise, and a warning that repeats itself is one readers skim.
      // Count OUTSIDE the echoed line — the warning quotes the whole
      // Requirements line first, so the raw echo is one legitimate occurrence.
      const afterEcho = w.slice(w.indexOf('`)') + 2);
      assert.strictEqual(
        (afterEcho.match(/REQ-03\.\.REQ-05/g) || []).length,
        1,
        `#3697-9g: the range token must be diagnosed exactly once: ${w}`,
      );
      // And the claim must be TRUE: a bracketed ID is selected, so it can never
      // appear in the skipped clause.
      assert.deepStrictEqual(
        analyzeRequirementsLine('[REQ-01, REQ-02]').citedReqIds,
        ['REQ-01', 'REQ-02'],
        '#3697-9g: square brackets are stripped by the selector',
      );
    },
  );

  test(
    '#3697-9h (over-cap token with no hyphen): an unexaminable OPERATOR must not silence the line',
    () => {
      // The continuation review's CLAIM B. `oversizedTokens` first filtered on
      // `includes('-')`, so a 2049-character run of dots between two IDs was
      // missed: R2 declined to classify it (capped) and nothing reported it, so
      // a line that warned before the round went silent after it.
      const line = `REQ-01 ${'.'.repeat(2049)} REQ-05`;
      const a = analyzeRequirementsLine(line);
      assert.strictEqual(a.hasSpacedRange, false, '#3697-9h: the operator is past the cap');
      assert.strictEqual(a.oversizedTokens.length, 1, '#3697-9h: and is recorded as unexaminable');
      assert.strictEqual(a.warn, true, '#3697-9h: so the line is not silent');
    },
  );

  test(
    '#3697-9i (over-cap token the SELECTOR took): a selected ID is verified, never "unverified"',
    () => {
      // The continuation review's MISSED finding. The selector is uncapped and
      // fully anchored, so a token it accepted was examined end to end.
      // Reporting it unverified because the secondary detector declined to
      // classify it is a contradiction inside one warning.
      const bigId = `R-${'1'.repeat(2047)}`;
      assert.strictEqual(bigId.length, 2049, `#3697-9i fixture is ${bigId.length} chars, expected 2049`);
      const a = analyzeRequirementsLine(bigId);
      assert.deepStrictEqual(a.citedReqIds, [bigId], '#3697-9i: it is a valid canonical REQ-ID');
      assert.deepStrictEqual(a.oversizedTokens, [], '#3697-9i: selected means verified');
      assert.strictEqual(a.warn, false, '#3697-9i: nothing to report');
    },
  );

  // ── Minor 4 ────────────────────────────────────────────────────────────────
  // A zero-selection non-placeholder line MUST warn — #3697's own acceptance
  // criterion says so in as many words. What was wrong is that it reported an
  // ADR citation as "Unparsed text", i.e. as requirement content it had failed
  // to read. Name what the residue actually is, and name the escape hatch.
  for (const [label, line] of [
    ['Deferred (see ADR-7)', 'Deferred (see ADR-7)'],
    ['N/A with citation', 'N/A (tracked in ADR-12)'],
  ]) {
    test(
      `#3697-10 (${label}): a zero-selection line still warns, but names ID-shaped TEXT rather ` +
      'than missed requirements, and points at the placeholder escape',
      () => {
        const a = analyzeRequirementsLine(line);
        assert.deepStrictEqual(a.citedReqIds, [], `#3697-10 (${label}): nothing is selected here`);
        const wr = formatRequirementsLineWarning('1', line, a);
        const w = reqLineText(wr);
        const wc = reqLineCode(wr);
        assert.strictEqual(
          wc, REQ_LINE_WARNING_CODE.misparse,
          `#3697-10 (${label}): zero selection is a demonstrated parse failure: ${wc}`,
        );
        assert.ok(w, `#3697-10 (${label}): a non-empty non-placeholder line selecting zero must warn`);
        assert.match(w, /ID-shaped text that was not selected/i, `#3697-10 (${label}): ${w}`);
        assert.doesNotMatch(
          w,
          /Unparsed text/i,
          `#3697-10 (${label}): the citation is not unparsed requirement content: ${w}`,
        );
        assert.doesNotMatch(
          w,
          /Range forms are not expanded/i,
          `#3697-10 (${label}): no range rule fired, so no range may be diagnosed: ${w}`,
        );
        assert.match(w, /write `TBD` or `None`/i, `#3697-10 (${label}): ${w}`);
      },
    );
  }

  // ── Census closure ─────────────────────────────────────────────────────────
  // The range-operator enumeration is a set the code fixes at author time over
  // a domain (separator spellings) that grows without it. Round 3's census
  // found the ASCII and typographic dashes split: U+2013/U+2014 were reached,
  // the five other Unicode dashes were not, and each miss is a SILENT
  // under-selection — #3697's own defect. They carry no collision risk because
  // they are not the REQ-ID separator (that is ASCII `-`), so they close.
  for (const [label, cp] of [
    ['U+2010 hyphen', '‐'],
    ['U+2011 non-breaking hyphen', '‑'],
    ['U+2012 figure dash', '‒'],
    ['U+2015 horizontal bar', '―'],
    ['U+2212 minus sign', '−'],
  ]) {
    test(`#3697-11 (${label}): a typographic dash is the same range operator at a different codepoint`, () => {
      const spaced = `RANGE-01 ${cp} RANGE-05`;
      assert.strictEqual(
        analyzeRequirementsLine(spaced).warn,
        true,
        `#3697-11 (${label}): spaced form must warn`,
      );
      const tight = `RANGE-01${cp}RANGE-05`;
      assert.strictEqual(
        analyzeRequirementsLine(tight).warn,
        true,
        `#3697-11 (${label}): tight form must warn`,
      );
      // And the collision the ASCII hyphen has must NOT arrive with them: a
      // date-shaped annotation stays silent because its own separators are
      // ASCII, so it never reaches the ID shape at all.
      assert.strictEqual(
        analyzeRequirementsLine(`RANGE-01 (target FY-2026-08)`).warn,
        false,
        `#3697-11 (${label}): the date-annotation control must stay silent`,
      );
    });
  }

  // Every dash takes the STRICT shape, whatever its codepoint. `PREFIX-\d+
  // <dash> \d+` is also a date and a sub-numbered ID, and that ambiguity is a
  // property of the shape rather than of which key was pressed. #3697-4 pins
  // the ASCII date annotation silent; these pin its seven typographic twins to
  // the same verdict. Two of them — U+2013 and U+2014 — warned BEFORE this PR,
  // so this arm fixes a pre-existing inconsistency as well as the one an
  // earlier round-3 commit briefly introduced for the other five.
  const ALL_DASHES = [
    ['ASCII hyphen-minus', '-'],
    ['U+2010 hyphen', '‐'],
    ['U+2011 non-breaking hyphen', '‑'],
    ['U+2012 figure dash', '‒'],
    ['U+2013 en dash', '–'],
    ['U+2014 em dash', '—'],
    ['U+2015 horizontal bar', '―'],
    ['U+2212 minus sign', '−'],
  ];

  for (const [label, d] of ALL_DASHES) {
    test(`#3697-13 (${label}): a date-shaped annotation must stay silent`, () => {
      const line = `RANGE-01 (target FY-2026${d}08)`;
      assert.strictEqual(
        analyzeRequirementsLine(line).warn,
        false,
        `#3697-13 (${label}): ${JSON.stringify(line)} is a date annotation, not a range`,
      );
      // The sub-numbered-ID reading of the same shape, beside a selected ID.
      const sub = `RANGE-01, API-2${d}01`;
      assert.strictEqual(
        analyzeRequirementsLine(sub).warn,
        false,
        `#3697-13 (${label}): ${JSON.stringify(sub)} is a sub-numbered ID, not a range`,
      );
    });

    test(`#3697-13b (${label}): a tight range with a FULL ID on both sides must still warn`, () => {
      const line = `RANGE-01${d}RANGE-05`;
      assert.strictEqual(
        analyzeRequirementsLine(line).rangeTokens.length,
        1,
        `#3697-13b (${label}): ${JSON.stringify(line)} is unambiguously a range`,
      );
    });
  }

  test('#3697-13c: the LOOSE operators keep their numeric endpoint', () => {
    // `..`, `…` and the word operators have no date or sub-number reading
    // between two numbers, so the strict shape would cost them coverage for
    // nothing. They are deliberately not moved.
    for (const line of ['RANGE-01…05', 'RANGE-01..05', 'RANGE-01through05']) {
      assert.strictEqual(
        analyzeRequirementsLine(line).rangeTokens.length,
        1,
        `#3697-13c: ${JSON.stringify(line)} must still read as a tight range`,
      );
    }
  });

  test('#3697-13d: the accepted false negative is now symmetric across dashes', () => {
    // `RANGE-01, RANGE-02-05` is silent in the shipped design — the strict
    // shape accepts that, deliberately, for the dash people actually type.
    // Every other dash now accepts it identically; the inconsistency, not the
    // gap, is what round 3 removed. A BARE `RANGE-02<dash>05` still warns,
    // because it selects nothing and R3 catches it.
    for (const [label, d] of ALL_DASHES) {
      assert.strictEqual(
        analyzeRequirementsLine(`RANGE-01, RANGE-02${d}05`).warn,
        false,
        `#3697-13d (${label}): mixed-list numeric endpoint is the accepted false negative`,
      );
      assert.strictEqual(
        analyzeRequirementsLine(`RANGE-02${d}05`).warn,
        true,
        `#3697-13d (${label}): a bare zero-selection line must still warn via R3`,
      );
    }
  });

  test('#3697-12: the ASCII-hyphen strict shape is unchanged by the dash widening', () => {
    // `LETTERS-\d+-\d+` is also a date and a sub-numbered ID, which is why the
    // bare-hyphen tight arm demands a full ID on both sides. Widening the
    // NOHYPHEN arm must not relax that.
    for (const line of ['RANGE-01-05', 'FY-2026-08', 'API-2-01']) {
      assert.strictEqual(
        analyzeRequirementsLine(line).rangeTokens.length,
        0,
        `#3697-12: ${JSON.stringify(line)} must not read as a tight range`,
      );
    }
    assert.strictEqual(
      analyzeRequirementsLine('RANGE-01-RANGE-05').rangeTokens.length,
      1,
      '#3697-12: the full-ID-both-sides spelling must still read as a range',
    );
  });
});

// ─── #2572: phase-SUMMARY artifact↔disk advisory at phase completion ─────────
//
// A SUMMARY asserts "I created these files". Until #2572 nothing checked that
// claim for phase summaries — `verify-summary` existed but was only ever
// pointed at `.planning/research/SUMMARY.md`, so an interrupted or
// over-reported phase counted toward 100% silently.
//
// The advisory joins the existing `warnings[]` channel of `phase complete`
// (rendered by execute-phase.md's "If has_warnings is true" step). It is
// advisory ONLY: the completion GATE is readVerificationStatus, untouched here.

function build2572SummaryArtifactFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2572-artifact-'));
  const planDir = path.join(tmpDir, '.planning');
  const dirtyDir = path.join(planDir, 'phases', '01-dirty');
  const cleanDir = path.join(planDir, 'phases', '02-clean');
  fs.mkdirSync(dirtyDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });

  // Only these two land on disk.
  fs.writeFileSync(path.join(tmpDir, 'src/landed-one.ts'), 'x\n');
  fs.writeFileSync(path.join(tmpDir, 'src/landed-two.ts'), 'x\n');

  fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
    '# Roadmap', '',
    '- [ ] Phase 01: Dirty',
    '- [ ] Phase 02: Clean', '',
    '### Phase 01: Dirty',
    '**Goal:** Ship the dirty thing',
    '**Plans:** 1 plans', '',
    '### Phase 02: Clean',
    '**Goal:** Ship the clean thing',
    '**Plans:** 1 plans', '',
    '## Progress', '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 01. Dirty | 0/1 | Not started | - |',
    '| 02. Clean | 0/1 | Not started | - |',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(planDir, 'STATE.md'), [
    '# State', '',
    '**Current Phase:** 01',
    '**Current Phase Name:** Dirty',
    '**Status:** In progress',
    '**Completed Phases:** 0',
    '**Total Phases:** 2',
    '**Progress:** 0%',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(dirtyDir, '01-01-PLAN.md'), '# Plan\nDo the work.\n');
  // Frontmatter uses the shipped template's YAML flow sequence on purpose: the
  // bracket artifact it once produced must not surface as a phantom warning.
  fs.writeFileSync(path.join(dirtyDir, '01-01-SUMMARY.md'), [
    '---',
    'phase: 01-dirty',
    'key-files:',
    '  created: [src/landed-one.ts, src/never-landed.ts]',
    'status: complete',
    '---', '',
    '# Phase 1 Summary', '',
    'Created `src/landed-one.ts` and `src/never-landed.ts`.',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(cleanDir, '02-01-PLAN.md'), '# Plan\nDo the work.\n');
  fs.writeFileSync(path.join(cleanDir, '02-01-SUMMARY.md'), [
    '---',
    'phase: 02-clean',
    'key-files:',
    '  created: [src/landed-two.ts]',
    'status: complete',
    '---', '',
    '# Phase 2 Summary', '',
    'Created `src/landed-two.ts`.',
    '',
  ].join('\n'));

  return { tmpDir };
}

describe('#2572: phase complete warns when a SUMMARY claims files that never landed', () => {
  test('#2572-1: a SUMMARY naming a file that is not on disk produces a warning at completion', () => {
    const { tmpDir } = build2572SummaryArtifactFixture();
    try {
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      assert.ok(
        warnings.some((w) => w.includes('src/never-landed.ts')),
        `#2572-1 FAILED: expected a warning naming src/never-landed.ts, got: ${JSON.stringify(warnings)}`,
      );
      assert.ok(
        warnings.some((w) => w.includes('01-01-SUMMARY.md')),
        `#2572-1 FAILED: the warning must name the SUMMARY it came from, got: ${JSON.stringify(warnings)}`,
      );
      assert.strictEqual(parsed.has_warnings, true, '#2572-1 FAILED: has_warnings must be true');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#2572-2: the advisory is ADVISORY — completion still succeeds and reports the phase complete', () => {
    const { tmpDir } = build2572SummaryArtifactFixture();
    try {
      const stateBefore = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
      const parsed = JSON.parse(output);
      assert.strictEqual(parsed.completed_phase, '1', '#2572-2 FAILED: completion must not be blocked by the advisory');
      assert.strictEqual(parsed.state_updated, true, '#2572-2 FAILED: STATE.md must still be written');
      // #3685: earn the `true` above — assert STATE.md's content actually
      // differs from the pre-call snapshot.
      const stateAfter = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
      assert.notEqual(stateAfter, stateBefore, '#3685: STATE.md content must actually change when state_updated is true');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#2572-3 (control): a phase whose SUMMARY files all exist emits NO artifact warning', () => {
    const { tmpDir } = build2572SummaryArtifactFixture();
    try {
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '2'], tmpDir);
      const parsed = JSON.parse(output);
      const warnings = parsed.warnings || [];
      assert.ok(
        !warnings.some((w) => /not on disk/.test(w)),
        `#2572-3 FAILED: a clean phase must emit no artifact advisory. This is the ` +
        `"absent for a clean one" half — and the fixture references a real '/'-bearing ` +
        `path, so silence here is earned, not vacuous. Got: ${JSON.stringify(warnings)}`,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#2572-4: the shipped template frontmatter flow sequence produces no phantom "[path" warning', () => {
    const { tmpDir } = build2572SummaryArtifactFixture();
    try {
      const { output } = runVerifiedPhaseComplete(['phase', 'complete', '2'], tmpDir);
      const warnings = JSON.parse(output).warnings || [];
      assert.ok(
        !warnings.some((w) => w.includes('[src/')),
        `#2572-4 FAILED (#2685 Blocker 1): a YAML flow sequence in frontmatter must not ` +
        `leak a bracket-prefixed candidate. Got: ${JSON.stringify(warnings)}`,
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

// Outer scope shared by the two fold blocks below (deliberately NOT module-scope:
// this file already declares a distinct, 3-arg `runVerifiedPhaseComplete(args, tmpDir, env)`
// at line 54 used throughout the rest of the file; nesting here avoids shadowing it).
//
// IIFE, not a bare `{ }` block: this file has no top-level 'use strict', so a plain
// block is sloppy-mode and Annex B function-hoisting semantics apply — a `function`
// declared directly inside a bare block still leaks out and REASSIGNS the enclosing
// (module-scope) `runVerifiedPhaseComplete` var the moment this block runs, clobbering
// the real one at line 54 for every call site in the file (test() bodies are deferred
// and all run after this synchronous top-level code, so every caller ends up hitting
// this one). Wrapping in a strict-mode function expression suppresses Annex B leakage,
// matching how the two original un-consolidated copies were each scoped inside a
// strict-mode `describe(() => { 'use strict'; ... })` arrow function body.
(function () {
'use strict';
/**
 * Write a passed-VERIFICATION marker for the phase, then run `phase complete N`.
 * Mirrors phase.test.cjs's writePassedVerificationForPhase: a `<phase>-VERIFICATION.md`
 * with `status: passed` frontmatter. Requires the phase directory to exist.
 *
 * Shared by the folded:issue-2945-phase-complete-checkbox-rollback and
 * folded:issue-2949-phase-complete-stage3-sentinel blocks below — both fold sources
 * defined this same helper independently; consolidated to one definition (PR #3339
 * review, Fowler-baseline duplication finding) since both bodies were functionally
 * identical modulo variable naming.
 */
function runVerifiedPhaseComplete(args, tmpDir) {
  const argv = Array.isArray(args) ? args : args.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  const completeIdx = argv.findIndex((t, i) => t === 'complete' && argv[i - 1] === 'phase');
  const phase = argv[completeIdx + 1];
  const phasesDir = path.join(tmpDir, '.planning', 'phases');
  const wanted = parseInt(String(phase).replace(/^0+/, ''), 10);
  const phaseDirName = fs.readdirSync(phasesDir).find((name) => {
    const m = name.match(/^(\d+)/);
    return m && parseInt(m[1], 10) === wanted;
  });
  if (!phaseDirName) throw new Error(`no phase directory for phase ${phase}`);
  fs.writeFileSync(
    path.join(phasesDir, phaseDirName, `${phase}-VERIFICATION.md`),
    ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
  );
  return runGsdTools(args, tmpDir);
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/issue-2945-phase-complete-checkbox-rollback.test.cjs — H3 Wave 7 test-hygiene sweep (#3339)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe('folded:issue-2945-phase-complete-checkbox-rollback (#3339)', () => {
'use strict';
process.env.GSD_TEST_MODE = '1';

/**
 * Regression test for #2945 — `phase complete`'s inline REQUIREMENTS.md checkbox
 * flip is traceability-blind: it flips `- [ ] **REQ-ID**` → `- [x]` unconditionally,
 * then attempts the traceability-row write, and KEEPS the flip when the row exists
 * but rejects the write (Out/Deferred/Blocked). The sibling `requirements.mark-complete`
 * got the #2788 defect-2 rollback; `cmdPhaseComplete`'s inline copy did not.
 *
 * The fix ports the rollback from `cmdRequirementsMarkComplete` (src/milestone.cts):
 * capture beforeCheckbox, track whether the row write actually changed (tableHit), and
 * restore beforeCheckbox when the row EXISTS but rejects the write.
 *
 * Matrix: .gsd/bug/fix/2945-phase-complete-checkbox-rollback/50-test-matrix.md
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTempProject, cleanup } = require('./helpers.cjs');

// runVerifiedPhaseComplete is defined once, hoisted above both fold blocks (see
// the shared helper preceding the "Folded from tests/issue-2945-..." banner);
// this block closes over that module-scope definition.

describe('phase complete checkbox rollback (#2945)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-2945-');
  });
  afterEach(() => {
    cleanup(tmpDir);
  });

  /**
   * Scaffold a single-phase project whose ROADMAP cites the given REQ-IDs, with a
   * REQUIREMENTS.md whose traceability table rows carry the given statuses, then run
   * `phase complete 1`. Returns the REQUIREMENTS.md content after completion.
   */
  function completeWithRows(reqIds, rowStatuses) {
    const reqList = reqIds.join(', ');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n- [ ] Phase 1: The phase\n\n### Phase 1: The phase\n**Goal:** do it\n**Requirements:** ${reqList}\n**Plans:** 1 plans\n`,
    );
    const reqLines = reqIds.map((id) => `- [ ] **${id}**: a requirement`).join('\n');
    const tableRows = reqIds.map((id, i) => `| ${id} | Phase 1 | ${rowStatuses[i]} |`).join('\n');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements\n\n## v1 Requirements\n\n${reqLines}\n\n## Traceability\n\n| Requirement | Phase | Status |\n|-------------|-------|--------|\n${tableRows}\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** The phase\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`,
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-the-phase');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);
    return fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
  }

  test('deferredRowRollsBackCheckbox', () => {
    // Row 1 (failing-first regression): a Deferred row rejects the Status write, so the
    // checkbox must NOT flip (it stays [ ]), and the row must stay Deferred.
    const req = completeWithRows(['DEF-01'], ['Deferred']);
    assert.ok(req.includes('- [ ] **DEF-01**'), 'checkbox must stay [ ] when the row is Deferred (no silent divergence)');
    assert.ok(/^\| DEF-01 \| Phase 1 \| Deferred \|/m.test(req), 'row must stay Deferred');
    assert.ok(!req.includes('- [x] **DEF-01**'), 'checkbox must NOT have flipped to [x]');
  });

  test('blockedRowRollsBackCheckbox', () => {
    // Row 2: an Out/Blocked row likewise rejects the write → checkbox stays [ ].
    const req = completeWithRows(['BLK-01'], ['Blocked']);
    assert.ok(req.includes('- [ ] **BLK-01**'), 'checkbox must stay [ ] when the row is Blocked');
    assert.ok(/^\| BLK-01 \| Phase 1 \| Blocked \|/m.test(req), 'row must stay Blocked');
    assert.ok(!req.includes('- [x] **BLK-01**'), 'checkbox must NOT have flipped to [x]');
  });

  test('pendingRowStillFlipsAndAdvances', () => {
    // Row 3 (negative-space / unchanged forward behavior): a Pending row accepts the write,
    // so the checkbox MUST flip to [x] and the row MUST advance to Complete. An over-broad
    // rollback would break this.
    const req = completeWithRows(['FWD-01'], ['Pending']);
    assert.ok(req.includes('- [x] **FWD-01**'), 'checkbox MUST flip to [x] for a Pending (forward) row');
    assert.ok(/^\| FWD-01 \| Phase 1 \| Complete \|/m.test(req), 'row MUST advance to Complete');
  });

  test('noRowStillFlipsCheckbox', () => {
    // Row 4 (acceptance #3): a cited REQ-ID with NO traceability row → checkbox still flips
    // (nothing to disagree with). The rollback only fires when a row EXISTS and rejects.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n- [ ] Phase 1: The phase\n\n### Phase 1: The phase\n**Goal:** do it\n**Requirements:** NOROW-01\n**Plans:** 1 plans\n`,
    );
    // REQUIREMENTS.md with the checkbox but NO traceability table.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements\n\n## v1 Requirements\n\n- [ ] **NOROW-01**: a requirement with no traceability row\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 01\n**Current Phase Name:** The phase\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`,
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-the-phase');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);
    const req = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
    assert.ok(req.includes('- [x] **NOROW-01**'), 'checkbox MUST flip to [x] when no traceability row exists');
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/issue-2949-phase-complete-stage3-sentinel.test.cjs — H3 Wave 7 test-hygiene sweep (#3339)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe('folded:issue-2949-phase-complete-stage3-sentinel (#3339)', () => {
'use strict';
process.env.GSD_TEST_MODE = '1';

/**
 * Regression test for #2949 — `phase complete`'s stage-3 lowest-outstanding-override
 * loop admits unchecked `0.x` backlog sentinel rows as `next_phase`, corrupting STATE.md
 * and desyncing `current_phase` from `current_phase_name`.
 *
 * Root cause: `src/phase.cts` stage-3 condition `!isChecked && comparePhaseNum(cbm[2], phaseNum) < 0`
 * has no sentinel filter, so `comparePhaseNum("0.1","12") === -12` admits the `0.x` backlog row.
 * The fix adds `&& !isSentinelPhaseId(cbm[2])` (reusing the existing zero-caller predicate), which
 * excludes both sentinel ranges (0 and 999). Stage-3 only here — PR #2815 (in-flight) covers
 * stages 1-2 for #2786.
 *
 * Matrix: .gsd/bug/fix/2949-phase-complete-stage3-sentinel-filter/50-test-matrix.md
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTempProject, cleanup } = require('./helpers.cjs');

// runVerifiedPhaseComplete is defined once, in the outer scope shared by this block
// and the folded:issue-2945-phase-complete-checkbox-rollback block above (see the
// shared helper preceding that block's banner comment); this block closes over it.

describe('phase complete stage-3 sentinel filter (#2949)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-2949-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Scaffold a phase dir with one executed plan (PLAN + SUMMARY). */
  function scaffoldPhase(slug, planNum) {
    const dir = path.join(tmpDir, '.planning', 'phases', slug);
    fs.mkdirSync(dir, { recursive: true });
    const padded = String(planNum).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan');
    fs.writeFileSync(path.join(dir, `${padded}-01-SUMMARY.md`), '# Summary');
  }

  test('zeroXSentinelDoesNotBecomeNextPhase', () => {
    // Row 1 (failing-first regression): completing the last real phase with an unchecked
    // 0.x backlog sentinel row present must NOT select the sentinel as next_phase.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 0.1: Backlog sentinel item** — deferred work
- [x] **Phase 11: First phase** (completed 2025-01-01)
- [ ] **Phase 12: Last phase**

### Phase 11: First phase
**Goal:** first
**Plans:** 1 plans

### Phase 12: Last phase
**Goal:** last
**Plans:** 1 plans
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 12\n**Current Phase Name:** Last phase\n**Status:** In progress\n**Current Plan:** 12-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 12\n`,
    );
    scaffoldPhase('11-first-phase', 11);
    scaffoldPhase('12-last-phase', 12);

    const result = runVerifiedPhaseComplete('phase complete 12', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);

    assert.strictEqual(output.completed_phase, '12');
    assert.strictEqual(output.is_last_phase, true, '0.x sentinel must not prevent milestone completion (is_last_phase=true)');
    assert.strictEqual(output.next_phase, null, '0.x sentinel must not be selected as next_phase');

    // STATE.md current_phase must stay on the completed phase (12), not advance to 0.1.
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(!/\*\*Current Phase:\*\*\s*0\.1/i.test(state), 'STATE.md current_phase must NOT have advanced to the 0.x sentinel');
  });

  test('realLowerOutstandingPhaseStillSelected', () => {
    // Row 2 (#2028 non-regression): a REAL lower-numbered unchecked phase must STILL be
    // selected as next_phase. The sentinel filter must not over-broaden to real phases.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 9: Skipped-then-resumed phase**
- [ ] **Phase 10: Current phase**

### Phase 9: Skipped-then-resumed phase
**Goal:** nine
**Plans:** 1 plans

### Phase 10: Current phase
**Goal:** ten
**Plans:** 1 plans
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 10\n**Current Phase Name:** Current phase\n**Status:** In progress\n**Current Plan:** 10-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 10\n`,
    );
    scaffoldPhase('09-skipped-then-resumed-phase', 9);
    scaffoldPhase('10-current-phase', 10);

    const result = runVerifiedPhaseComplete('phase complete 10', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);

    // A real lower phase (9) IS selected — the #2028 out-of-order behavior is preserved.
    // next_phase may be padded ("09") or unpadded ("9"); compare numerically.
    assert.strictEqual(output.is_last_phase, false, 'a real lower outstanding phase must keep is_last_phase=false');
    const nextNum = parseInt(String(output.next_phase), 10);
    assert.strictEqual(nextNum, 9, `real lower phase 9 must be selected as next_phase (got ${output.next_phase})`);
  });

  test('zeroXSentinelNoCurrentPhaseDesync', () => {
    // Row 3 (acceptance #3/#4): current_phase and current_phase_name must not desync when
    // a 0.x sentinel is present and the milestone completes.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 0.1: Backlog**
- [ ] **Phase 5: Only phase**

### Phase 5: Only phase
**Goal:** five
**Plans:** 1 plans
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 5\n**Current Phase Name:** Only phase\n**Status:** In progress\n**Current Plan:** 05-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 5\n`,
    );
    scaffoldPhase('05-only-phase', 5);

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'milestone completes despite the 0.x sentinel');

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    // current_phase must NOT have advanced to 0.1 (no desync into the sentinel).
    assert.ok(!/\*\*Current Phase:\*\*\s*0\.1/i.test(state), 'no desync: current_phase did not advance to 0.1');
  });

  test('checkedZeroXSentinelIrrelevant', () => {
    // Row 4 (boundary): a CHECKED 0.x sentinel is irrelevant — completing the last real phase
    // still completes the milestone.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [x] **Phase 0.1: Already-done backlog item**
- [ ] **Phase 3: Last phase**

### Phase 3: Last phase
**Goal:** three
**Plans:** 1 plans
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Current Phase:** 3\n**Current Phase Name:** Last phase\n**Status:** In progress\n**Current Plan:** 03-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working on phase 3\n`,
    );
    scaffoldPhase('03-last-phase', 3);

    const result = runVerifiedPhaseComplete('phase complete 3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'checked sentinel is irrelevant; milestone completes');
    assert.strictEqual(output.next_phase, null);
  });
});
  });
}
})();

// #3350 — phase complete: a merely-positionally-next higher phase heading
// (stage 2) must not mask a genuinely-outstanding lower phase (stage 3), and
// STATE.md frontmatter's current_phase/current_phase_name must stay paired.
// Matrix: .gsd/bug/fix-3350-phase-complete-name-desync/50-test-matrix.md
describe('phase complete lowest-outstanding vs positional-next (#3350)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-3350-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Scaffold a phase dir with one executed plan (PLAN + SUMMARY). */
  function scaffoldPhase(slug, planNum) {
    const dir = path.join(tmpDir, '.planning', 'phases', slug);
    fs.mkdirSync(dir, { recursive: true });
    const padded = String(planNum).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan');
    fs.writeFileSync(path.join(dir, `${padded}-01-SUMMARY.md`), '# Summary');
  }

  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');

  /**
   * Row-4 roadmap: phase 5 is completed (dir on disk); phases 3 and 4 are
   * outstanding (unchecked, never executed, no dirs — optional); higher
   * headings 6 and 7 are pre-declared with no dirs (stage-1 miss, stage-2 hit).
   */
  function writeRow4Roadmap({ withLowerDirs = false, withHigherDir = false } = {}) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 3: Attestation Freeze**
- [ ] **Phase 4: Corpus Maturation**
- [ ] **Phase 5: Harness Mechanization**
- [ ] **Phase 6: Oracle Re-Hardening**
- [ ] **Phase 7: Recall Monitoring**

### Phase 3: Attestation Freeze
**Goal:** three
**Plans:** 1 plans

### Phase 4: Corpus Maturation
**Goal:** four
**Plans:** 1 plans

### Phase 5: Harness Mechanization
**Goal:** five
**Plans:** 1 plans

### Phase 6: Oracle Re-Hardening
**Goal:** six
**Plans:** 1 plans

### Phase 7: Recall Monitoring
**Goal:** seven
**Plans:** 1 plans
`,
    );
    scaffoldPhase('05-harness-mechanization', 5);
    if (withLowerDirs) {
      scaffoldPhase('03-attestation-freeze', 3);
      scaffoldPhase('04-corpus-maturation', 4);
    }
    if (withHigherDir) {
      scaffoldPhase('06-oracle-re-hardening', 6);
    }
  }

  /** Explicit-field STATE.md (body fields present — the 0xdhx fixture shape). */
  function writeExplicitState() {
    fs.writeFileSync(
      statePath(),
      `# State

**Current Phase:** 5
**Current Phase Name:** Harness Mechanization
**Status:** In progress
**Current Plan:** 05-01
**Last Activity:** 2025-01-01
**Last Activity Description:** Working on phase 5
`,
    );
  }

  /**
   * Narrative-prose STATE.md (NO body fields) with frontmatter parked on the
   * just-completed phase — the filed #3350 shape: without the pairing override
   * current_phase stays at 5 while current_phase_name advances.
   */
  function writeNarrativeState() {
    fs.writeFileSync(
      statePath(),
      `---
current_phase: 5
current_phase_name: Harness Mechanization
---

# State

We are wrapping up phase 5 of the milestone; the next actionable phase is
still to be determined by the roadmap.
`,
    );
  }

  function parseFrontmatterField(content, key) {
    const m = content.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  }

  test('lowerOutstandingBeatsHigherHeading', () => {
    // Row 4 (failing-first): completing 5 with outstanding 3/4 AND pre-declared
    // higher headings 6/7 must pick the lowest outstanding phase (3), not the
    // positionally-next heading (6).
    writeRow4Roadmap();
    writeExplicitState();

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);

    assert.strictEqual(output.completed_phase, '5');
    assert.strictEqual(output.is_last_phase, false, 'a higher phase exists — not last');
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      3,
      `lowest outstanding phase 3 must be next_phase (got ${output.next_phase})`,
    );
    assert.strictEqual(output.next_phase_name, 'attestation-freeze');
  });

  test('narrativeStateFrontmatterPairing', () => {
    // Row 4 + acceptance #2/#5 (failing-first): with a narrative STATE.md and
    // frontmatter parked on the completed phase, BOTH frontmatter fields must
    // describe the resolved next phase (3) after the write — never a split.
    writeRow4Roadmap();
    writeNarrativeState();

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(parseInt(String(output.next_phase), 10), 3);

    const state = fs.readFileSync(statePath(), 'utf-8');
    const fmPhase = parseFrontmatterField(state, 'current_phase');
    const fmName = parseFrontmatterField(state, 'current_phase_name');
    assert.ok(fmPhase !== null, 'frontmatter current_phase must exist');
    assert.ok(fmName !== null, 'frontmatter current_phase_name must exist');
    assert.strictEqual(
      parseInt(fmPhase, 10),
      3,
      `current_phase must advance to the resolved next phase 3 (got ${fmPhase})`,
    );
    assert.match(fmName, /attestation freeze/i, `current_phase_name must name phase 3 (got ${fmName})`);
  });

  test('higherStillWinsWhenNoLowerOutstanding', () => {
    // Row 2 non-regression (acceptance #4): N+k really is the correct next phase
    // when no lower phase is genuinely outstanding.
    writeRow4Roadmap();
    writeExplicitState();
    // Check phases 3 and 4 off — the higher heading is then the right answer.
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    fs.writeFileSync(
      roadmapPath,
      fs.readFileSync(roadmapPath, 'utf-8')
        .replace('- [ ] **Phase 3: Attestation Freeze**', '- [x] **Phase 3: Attestation Freeze**')
        .replace('- [ ] **Phase 4: Corpus Maturation**', '- [x] **Phase 4: Corpus Maturation**'),
    );

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(parseInt(String(output.next_phase), 10), 6, 'positionally-next 6 wins when no lower phase is outstanding');
    assert.strictEqual(output.is_last_phase, false);
  });

  test('lowerOnlyStillSelected', () => {
    // Row 3 non-regression (#2028 original shape): lower outstanding, no higher.
    writeRow4Roadmap();
    writeExplicitState();
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    let roadmap = fs.readFileSync(roadmapPath, 'utf-8');
    roadmap = roadmap
      .replace('- [ ] **Phase 6: Oracle Re-Hardening**\n', '')
      .replace('- [ ] **Phase 7: Recall Monitoring**\n', '')
      .replace('### Phase 6: Oracle Re-Hardening\n**Goal:** six\n**Plans:** 1 plans\n\n', '')
      .replace('### Phase 7: Recall Monitoring\n**Goal:** seven\n**Plans:** 1 plans\n', '');

    fs.writeFileSync(roadmapPath, roadmap);

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(parseInt(String(output.next_phase), 10), 3, '#2028 behavior preserved');
    assert.strictEqual(output.is_last_phase, false);
  });

  test('nothingOutstandingStillCompletesMilestone', () => {
    // Row 1 non-regression: no higher phase (heading or dir) and no unchecked
    // lower phase → is_last_phase stays true. Higher HEADINGS alone keep
    // is_last_phase false (stage 2 matches headings regardless of checkbox
    // state), so this fixture drops them entirely.
    writeRow4Roadmap();
    writeExplicitState();
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    let roadmap = fs.readFileSync(roadmapPath, 'utf-8');
    roadmap = roadmap
      .replace('- [ ] **Phase 3: Attestation Freeze**', '- [x] **Phase 3: Attestation Freeze**')
      .replace('- [ ] **Phase 4: Corpus Maturation**', '- [x] **Phase 4: Corpus Maturation**')
      .replace('- [ ] **Phase 6: Oracle Re-Hardening**\n', '')
      .replace('- [ ] **Phase 7: Recall Monitoring**\n', '')
      .replace('### Phase 6: Oracle Re-Hardening\n**Goal:** six\n**Plans:** 1 plans\n\n', '')
      .replace('### Phase 7: Recall Monitoring\n**Goal:** seven\n**Plans:** 1 plans\n', '');
    fs.writeFileSync(roadmapPath, roadmap);

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'nothing outstanding — milestone completes');
    assert.strictEqual(output.next_phase, null);
  });

  test('sentinelStillExcludedWithHigherPresent', () => {
    // Acceptance #3: the #2949 sentinel filter keeps working alongside the
    // ungate — an unchecked 0.x backlog row never becomes next_phase.
    writeRow4Roadmap();
    writeExplicitState();
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    fs.writeFileSync(
      roadmapPath,
      '- [ ] **Phase 0.1: Backlog sentinel item**\n' + fs.readFileSync(roadmapPath, 'utf-8'),
    );

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      3,
      `real phase 3 (not the 0.1 sentinel) is next_phase (got ${output.next_phase})`,
    );
  });

  test('explicitBodyFieldsMoveTogether', () => {
    // Row 4 explicit-field variant (0xdhx fixture A): the body fields AND the
    // frontmatter must move to phase 3 together — never both-wrong on 6.
    writeRow4Roadmap();
    writeExplicitState();

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(parseInt(String(output.next_phase), 10), 3);

    const state = fs.readFileSync(statePath(), 'utf-8');
    assert.ok(/\*\*Current Phase:\*\*\s*3\b/.test(state), `body Current Phase must be 3, got: ${state.match(/\*\*Current Phase:\*\*.*/)?.[0]}`);
    assert.match(state, /\*\*Current Phase Name:\*\*\s*Attestation Freeze/);
    const fmPhase = parseFrontmatterField(state, 'current_phase');
    const fmName = parseFrontmatterField(state, 'current_phase_name');
    assert.strictEqual(parseInt(fmPhase, 10), 3, `frontmatter current_phase must derive to 3 (got ${fmPhase})`);
    assert.match(fmName, /attestation freeze/i, `frontmatter current_phase_name must name phase 3 (got ${fmName})`);
  });

  test('diskPresentHigherStillLosesToLowerOutstanding', () => {
    // Row 4 stage-1 variant (failing-first): a higher phase directory ON DISK
    // (stage-1 hit) also must not mask an outstanding lower phase.
    writeRow4Roadmap({ withHigherDir: true });
    writeExplicitState();

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      3,
      `lowest outstanding phase 3 beats the on-disk higher phase 6 (got ${output.next_phase})`,
    );
  });
});

describe('phase complete lowest-outstanding vs positional-last (#4078)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4078-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');
  const roadmapPath = () => path.join(tmpDir, '.planning', 'ROADMAP.md');

  /** Scaffold a phase dir with one executed plan (PLAN + SUMMARY). */
  function scaffoldPhase(slug, planNum) {
    const dir = path.join(tmpDir, '.planning', 'phases', slug);
    fs.mkdirSync(dir, { recursive: true });
    const padded = String(planNum).padStart(2, '0');
    fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan');
    fs.writeFileSync(path.join(dir, `${padded}-01-SUMMARY.md`), '# Summary');
  }

  /**
   * #4078 fixture shape: the original roadmap's phase rows (2–17) use the
   * bullet-house em-dash grammar the canonical lookup has accepted since #2199
   * (`- [ ] **Phase N — Name**`), while the later phase.add-ingested Phase 18
   * uses the colon grammar both the template and the scaffold emit. Only the
   * colon rows parse under the pre-fix next-phase scan, so the positionally
   * LAST parseable phase (18) won over the lowest outstanding phase (2).
   */
  function writeMixedGrammarRoadmap() {
    const summaryRows = [
      '- [ ] **Phase 1: Bootstrap**',
      '- [ ] **Phase 2 — Python 3.14 Source and CI Compatibility**',
      '- [ ] **Phase 3 — Packaging Refresh**',
      '- [ ] **Phase 17 — Docs Sweep**',
      '- [ ] **Phase 18: Codex Automation Disposition**',
    ];
    fs.writeFileSync(
      roadmapPath(),
      [
        '# Roadmap',
        '',
        '## Phases',
        ...summaryRows,
        '',
        '### Phase 18: Codex Automation Disposition',
        '**Requirements**: TBD',
        '',
        '1. TBD — run /gsd:plan-phase 18 to break down.',
        '',
      ].join('\n'),
    );
    scaffoldPhase('01-bootstrap', 1);
  }

  /** Uniform em-dash grammar (no colon rows at all) — phases 1..5, complete N. */
  function writeDashRoadmap({ completeBox = null } = {}) {
    const names = ['Bootstrap', 'Source Compat', 'Packaging', 'Release', 'Docs Sweep'];
    let rows = names.map((n, i) => `- [ ] **Phase ${i + 1} — ${n}**`);
    if (completeBox !== null) rows[completeBox - 1] = rows[completeBox - 1].replace('- [ ]', '- [x]');
    fs.writeFileSync(
      roadmapPath(),
      ['# Roadmap', '', '## Phases', ...rows, ''].join('\n'),
    );
  }

  function writeExplicitState(phaseNum, phaseName) {
    fs.writeFileSync(
      statePath(),
      [
        '# State',
        '',
        `**Current Phase:** ${phaseNum}`,
        `**Current Phase Name:** ${phaseName}`,
        '**Status:** In progress',
        '**Current Plan:** 01-01',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working',
        '',
      ].join('\n'),
    );
  }

  function parseFrontmatterField(content, key) {
    const m = content.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  }

  test('mixedGrammarLowestOutstandingNotPositionalLast', () => {
    // Row 1 (failing-first regression from the issue): completing Phase 1 of an
    // 18-phase roadmap whose original rows use the em-dash bullet grammar must
    // advance to the lowest outstanding phase (2), NOT the positionally-last
    // colon-form row (18) merely because it is the only row the pre-fix scan
    // could parse.
    writeMixedGrammarRoadmap();
    writeExplicitState(1, 'Bootstrap');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);

    assert.strictEqual(output.completed_phase, '1');
    assert.strictEqual(output.is_last_phase, false, 'phases 2–18 remain — not last');
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      2,
      `lowest outstanding phase 2 must be next_phase, not the positionally-last phase 18 (got ${output.next_phase})`,
    );
    assert.match(String(output.next_phase_name), /python[- ]3\.14-source-and-ci-compatibility/i);
  });

  test('mixedGrammarStateMovesToPhaseTwo', () => {
    // Row 2: the resolved next phase must actually be PERSISTED — body Current
    // Phase and frontmatter current_phase/current_phase_name all describe 2.
    writeMixedGrammarRoadmap();
    writeExplicitState(1, 'Bootstrap');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(parseInt(String(output.next_phase), 10), 2);

    const state = fs.readFileSync(statePath(), 'utf-8');
    assert.ok(/\*\*Current Phase:\*\*\s*2\b/.test(state), `body Current Phase must be 2, got: ${state.match(/\*\*Current Phase:\*\*.*/)?.[0]}`);
    const fmPhase = parseFrontmatterField(state, 'current_phase');
    const fmName = parseFrontmatterField(state, 'current_phase_name');
    assert.strictEqual(parseInt(fmPhase, 10), 2, `frontmatter current_phase must be 2 (got ${fmPhase})`);
    assert.match(fmName, /python 3\.14/i, `frontmatter current_phase_name must name phase 2 (got ${fmName})`);
  });

  test('uniformDashGrammarStillResolvesNext', () => {
    // Row 3: uniform em-dash grammar — no colon rows exist, so the pre-fix scan
    // found NO next phase at all; completing 1 must still resolve phase 2.
    writeDashRoadmap();
    scaffoldPhase('01-bootstrap', 1);
    writeExplicitState(1, 'Bootstrap');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      2,
      `next phase 2 must resolve from em-dash rows (got ${output.next_phase})`,
    );
    assert.strictEqual(output.is_last_phase, false);
  });

  test('dashGrammarAllCompleteStillEndsMilestone', () => {
    // Row 4 (negative space): completing the highest phase with every lower box
    // checked is still a legitimate milestone end — the widened grammar must not
    // manufacture an outstanding phase.
    writeDashRoadmap({ completeBox: 1 });
    scaffoldPhase('01-bootstrap', 1);
    scaffoldPhase('02-source-compat', 2);
    scaffoldPhase('03-packaging', 3);
    scaffoldPhase('04-release', 4);
    scaffoldPhase('05-docs-sweep', 5);
    const rp = roadmapPath();
    let roadmap = fs.readFileSync(rp, 'utf-8');
    roadmap = roadmap
      .replace('- [ ] **Phase 2 — Source Compat**', '- [x] **Phase 2 — Source Compat**')
      .replace('- [ ] **Phase 3 — Packaging**', '- [x] **Phase 3 — Packaging**')
      .replace('- [ ] **Phase 4 — Release**', '- [x] **Phase 4 — Release**');
    fs.writeFileSync(rp, roadmap);
    writeExplicitState(5, 'Docs Sweep');

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.is_last_phase, true, 'everything checked — milestone completes');
    assert.strictEqual(output.next_phase, null);
  });

  test('dashGrammarLowerOutstandingWins', () => {
    // Row 5 (#2028 through the widened grammar): completing 5 with 3 still
    // unchecked must fall BACK to the lowest outstanding phase 3. Phases 1, 2
    // and 4 are checked so 3 is genuinely the lowest outstanding box.
    writeDashRoadmap();
    const rp = roadmapPath();
    let roadmap = fs.readFileSync(rp, 'utf-8');
    roadmap = roadmap
      .replace('- [ ] **Phase 1 — Bootstrap**', '- [x] **Phase 1 — Bootstrap**')
      .replace('- [ ] **Phase 2 — Source Compat**', '- [x] **Phase 2 — Source Compat**')
      .replace('- [ ] **Phase 4 — Release**', '- [x] **Phase 4 — Release**');
    fs.writeFileSync(rp, roadmap);
    scaffoldPhase('03-packaging', 3);
    scaffoldPhase('05-docs-sweep', 5);
    writeExplicitState(5, 'Docs Sweep');

    const result = runVerifiedPhaseComplete('phase complete 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      3,
      `out-of-order completion must point at the lowest outstanding phase 3 (got ${output.next_phase})`,
    );
    assert.strictEqual(output.is_last_phase, false);
  });

  test('dashGrammarSentinelStillExcluded', () => {
    // Row 6 (#2949 through the widened grammar): an unchecked 0.x backlog row in
    // the dash grammar never becomes next_phase.
    writeDashRoadmap();
    scaffoldPhase('01-bootstrap', 1);
    scaffoldPhase('02-source-compat', 2);
    const rp = roadmapPath();
    fs.writeFileSync(
      rp,
      '- [ ] **Phase 0.1 — Backlog sentinel item**\n' + fs.readFileSync(rp, 'utf-8'),
    );
    writeExplicitState(1, 'Bootstrap');

    const result = runVerifiedPhaseComplete('phase complete 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(
      parseInt(String(output.next_phase), 10),
      2,
      `real phase 2 (not the 0.1 sentinel) is next_phase (got ${output.next_phase})`,
    );
  });
});

describe('phase complete — Status/Current Plan/Stopped at follow the next phase\'s disk state (#4824)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4824-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');

  function scaffold(slug, { plans = 0, summaries = 0, passed = false } = {}) {
    const dir = path.join(tmpDir, '.planning', 'phases', slug);
    fs.mkdirSync(dir, { recursive: true });
    const prefix = slug.split('-')[0];
    for (let i = 1; i <= plans; i++) {
      fs.writeFileSync(path.join(dir, `${prefix}-${String(i).padStart(2, '0')}-PLAN.md`), '# Plan');
    }
    for (let i = 1; i <= summaries; i++) {
      fs.writeFileSync(path.join(dir, `${prefix}-${String(i).padStart(2, '0')}-SUMMARY.md`), '# Summary');
    }
    if (passed) {
      fs.writeFileSync(path.join(dir, `${prefix}-VERIFICATION.md`), ['---', 'status: passed', '---', '', '# V', ''].join('\n'));
    }
  }

  /**
   * Phase 1 (the lowest outstanding phase) plus an inserted Phase 1.1 that is
   * completed. #4078 makes Phase 1 the next phase; its disk state is the
   * variable under test.
   */
  function setup(nextPhase) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Phases',
        '- [ ] **Phase 1: Verification**',
        '- [ ] **Phase 1.1: Hotfix** (INSERTED)',
        '- [ ] **Phase 2: Later**',
        '',
      ].join('\n'),
    );
    scaffold('01-verification', nextPhase);
    scaffold('01.1-hotfix', { plans: 1, summaries: 1, passed: true });
    fs.writeFileSync(
      statePath(),
      [
        '# State',
        '',
        '**Current Phase:** 1.1',
        '**Current Phase Name:** Hotfix',
        '**Status:** Executing Phase 1.1',
        '**Current Plan:** 1',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working',
        '',
        '## Session',
        '',
        '**Stopped at:** mid-plan',
        '',
      ].join('\n'),
    );
    const result = runGsdTools('phase complete 1.1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(String(output.next_phase), '1', 'precondition: #4078 selects Phase 1');
    return fs.readFileSync(statePath(), 'utf8');
  }

  const field = (state, name) => {
    const m = state.match(new RegExp(`^\\*\\*${name}:\\*\\*\\s*(.*)$`, 'm'));
    return m ? m[1].trim() : null;
  };

  test('an executed, unverified next phase is routed to verification, not planning', () => {
    const state = setup({ plans: 2, summaries: 2 });
    assert.doesNotMatch(field(state, 'Status'), /ready to plan/i);
    assert.match(field(state, 'Status'), /verification/i);
    assert.notStrictEqual(field(state, 'Current Plan'), 'Not started');
    assert.doesNotMatch(field(state, 'Stopped at'), /ready to plan/i);
    assert.match(field(state, 'Stopped at'), /ready to verify Phase 1/);
    assert.match(state, /^status: verifying$/m, 'frontmatter status follows the body');
  });

  test('a planned next phase with no summaries is routed to execution', () => {
    const state = setup({ plans: 2, summaries: 0 });
    assert.strictEqual(field(state, 'Status'), 'Ready to execute');
    assert.match(field(state, 'Stopped at'), /ready to execute Phase 1/);
    assert.doesNotMatch(state, /ready to plan/i);
  });

  test('a partly executed next phase points Current Plan at the first unexecuted plan', () => {
    const state = setup({ plans: 3, summaries: 1 });
    assert.strictEqual(field(state, 'Status'), 'In progress');
    assert.strictEqual(field(state, 'Current Plan'), '2');
    assert.match(field(state, 'Stopped at'), /ready to execute Phase 1/);
  });

  test('a next phase with no plans keeps Ready to plan / Not started', () => {
    const state = setup({ plans: 0, summaries: 0 });
    assert.strictEqual(field(state, 'Status'), 'Ready to plan');
    assert.strictEqual(field(state, 'Current Plan'), 'Not started');
    assert.match(field(state, 'Stopped at'), /ready to plan Phase 1/);
  });
});

// ─── #4901: the body Completed Phases counter only ratchets up ────────────────

describe('phase complete — body Completed Phases is not lowered by a narrower Progress table (#4901)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4901-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function run({ recordedCompleted, recordedTotal }) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '| --- | --- | --- | --- |',
        '| 1 | 1/1 | Complete | 2026-01-01 |',
        '| 2 | 1/1 | Complete | 2026-02-01 |',
        '| 3 | 1/1 | In Progress | - |',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '| --- | --- | --- | --- |',
        '| 4 | 0/1 | Not started | - |',
        '',
      ].join('\n'),
    );
    const dir = path.join(tmpDir, '.planning', 'phases', '03-three');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '03-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(dir, '03-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(dir, '03-VERIFICATION.md'), ['---', 'status: passed', '---', '', '# V', ''].join('\n'));
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '# State',
        '',
        '**Current Phase:** 3',
        '**Current Phase Name:** Three',
        '**Status:** Executing Phase 3',
        '**Current Plan:** 1',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working',
        `**Completed Phases:** ${recordedCompleted}`,
        `**Total Phases:** ${recordedTotal}`,
        '',
      ].join('\n'),
    );
    const result = runGsdTools('phase complete 3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    return fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
  }

  const field = (state, name) => {
    const m = state.match(new RegExp(`^\\*\\*${name}:\\*\\*\\s*(.*)$`, 'm'));
    return m ? m[1].trim() : null;
  };

  test('a project-wide counter above the first Progress table survives phase completion', () => {
    const state = run({ recordedCompleted: 49, recordedTotal: 60 });
    assert.strictEqual(field(state, 'Completed Phases'), '49');
    assert.strictEqual(field(state, 'Total Phases'), '60');
  });

  test('the body counter counts the current milestone\'s Progress table, as the frontmatter counter does', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '- ✅ **v1.0 Shipped** — Phases 1-5',
        '- 🚧 **v2.0 Current** — Phases 6-8',
        '',
        '<details>',
        '<summary>✅ v1.0 Shipped</summary>',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '| --- | --- | --- | --- |',
        '| 1 | 1/1 | Complete | 2026-01-01 |',
        '| 2 | 1/1 | Complete | 2026-01-02 |',
        '| 3 | 1/1 | Complete | 2026-01-03 |',
        '| 4 | 1/1 | Complete | 2026-01-04 |',
        '| 5 | 1/1 | Complete | 2026-01-05 |',
        '',
        '</details>',
        '',
        '## v2.0 Current',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '| --- | --- | --- | --- |',
        '| 6 | 1/1 | Complete | 2026-02-01 |',
        '| 7 | 1/1 | In Progress | - |',
        '| 8 | 0/1 | Not started | - |',
        '',
      ].join('\n'),
    );
    const dir = path.join(tmpDir, '.planning', 'phases', '07-seven');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '07-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(dir, '07-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(dir, '07-VERIFICATION.md'), ['---', 'status: passed', '---', '', '# V', ''].join('\n'));
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '# State',
        '',
        '**Current Phase:** 7',
        '**Current Phase Name:** Seven',
        '**Status:** Executing Phase 7',
        '**Current Plan:** 1',
        '**Last Activity:** 2025-01-01',
        '**Last Activity Description:** Working',
        '**Completed Phases:** 1',
        '**Total Phases:** 3',
        '',
      ].join('\n'),
    );
    const result = runGsdTools('phase complete 7', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    assert.strictEqual(field(state, 'Completed Phases'), '2', 'the v2.0 table has two Complete rows once phase 7 is done; the shipped v1.0 table must not be counted');
  });

  test('a counter below the derived count is still raised', () => {
    const state = run({ recordedCompleted: 0, recordedTotal: 4 });
    assert.ok(Number(field(state, 'Completed Phases')) >= 2, `expected the derived count to apply, got ${field(state, 'Completed Phases')}`);
  });
});

// ─── #3572: phase remove must not prepend a second frontmatter block ──────────

describe('bug #3572: phase remove must not corrupt STATE.md into two frontmatter blocks', () => {
  const ISSUE_STATE = [
    '---',
    'gsd_state_version: 1.0',
    'milestone: v1.0',
    'milestone_name: First',
    'current_phase: 2',
    'current_phase_name: Feature',
    'status: executing',
    'stopped_at: Phase 1 complete',
    'last_updated: "2026-08-16T10:00:00.000Z"',
    'last_activity: 2026-08-16',
    'last_activity_desc: "Phase 1 complete."',
    'progress:',
    '  total_phases: 2',
    '  completed_phases: 1',
    '  total_plans: 2',
    '  completed_plans: 1',
    '  percent: 50',
    '---',
    '',
    '# Project State',
    '',
    'Some prose here that must survive.',
    '',
  ].join('\n');

  const TWO_PHASE_ROADMAP = '# Roadmap\n\n## Milestone v1.0\n\n### Phase 1: Setup\n**Goal:** Bootstrap the project.\n\n### Phase 2: Feature\n**Goal:** Ship the feature.\n';

  function setupProject(t, stateMd = ISSUE_STATE, eol = '\n') {
    const tmpDir = createTempProject('gsd-3572-');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), TWO_PHASE_ROADMAP);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      stateMd.split('\n').join(eol),
    );
    t.after(() => cleanup(tmpDir));
    return tmpDir;
  }

  function fenceLineCount(content) {
    return content.split(/\r?\n/).filter((l) => l.trim() === '---').length;
  }

  test('#3572: phase remove of an inserted decimal phase keeps STATE.md a single frontmatter block', (t) => {
    const tmpDir = setupProject(t);
    // The issue's exact sequence: insert creates the directory; remove then has a
    // targetDir !== null, and the body lacks Total Phases/of-N — the trigger.
    let r = runGsdTools('phase insert 1 "Inserted probe"', tmpDir);
    assert.ok(r.success, `phase insert failed: ${r.error}`);
    const stateBeforeRemove = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    r = runGsdTools('phase remove 1.1', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    assert.strictEqual(JSON.parse(r.output).state_updated, true, 'the #2640 resync must still happen');

    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    // #3685: earn the `true` above — assert STATE.md's content actually
    // differs from the snapshot taken immediately before the remove call.
    assert.notEqual(after, stateBeforeRemove, '#3685: STATE.md content must actually change when state_updated is true');
    assert.ok(after.startsWith('---\n') || after.startsWith('---\r\n'), 'file must still OPEN with the frontmatter fence');
    assert.strictEqual(fenceLineCount(after), 2, `exactly one frontmatter block (2 fence lines); got ${fenceLineCount(after)}:\n${after.slice(0, 400)}`);
    assert.strictEqual((after.match(/gsd_state_version/g) || []).length, 1, 'exactly one gsd_state_version — no second derived block');
    assert.ok(after.includes('Some prose here that must survive.'), 'body prose must survive verbatim');
    assert.match(after, /^Total Phases:\s*\d+$/m, 'the inserted count field must live in the BODY (line-start), not before the first fence');
    // Pinned value: the body field counts DIRECTORIES on disk (0 after removing
    // the only directory); the frontmatter progress block derives from ROADMAP
    // (2 below) — the two counters have different provenance by design (#2640/#2528).
    assert.match(after, /^Total Phases:\s*0$/m, 'body field = remaining on-disk phase directories');
    const fm = after.match(/total_phases:\s*(\d+)/);
    assert.ok(fm, 'frontmatter progress.total_phases present');
    assert.strictEqual(fm[1], '2', `total_phases must resync to the 2 remaining roadmap phases; got ${fm[1]}`);
  });

  test('#3572: integer-phase remove with directory also stays single-block (strengthens #2640)', (t) => {
    const tmpDir = setupProject(t);
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-feature'), { recursive: true });
    const r = runGsdTools('phase remove 2', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.strictEqual(fenceLineCount(after), 2, `single frontmatter block; got ${fenceLineCount(after)}`);
    assert.ok(after.startsWith('---'), 'opens with the fence');
    assert.ok(after.includes('Some prose here that must survive.'), 'body prose preserved');
  });

  test('#3572: existing body Total Phases decremented in place, single block', (t) => {
    const stateWithField = ISSUE_STATE.replace(
      'Some prose here that must survive.',
      'Total Phases: 2\n\nSome prose here that must survive.',
    );
    const tmpDir = setupProject(t, stateWithField);
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-feature'), { recursive: true });
    const r = runGsdTools('phase remove 2', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.strictEqual(fenceLineCount(after), 2, 'single frontmatter block');
    const bodyCounts = after.match(/^Total Phases:\s*(\d+)$/gm) || [];
    assert.strictEqual(bodyCounts.length, 1, `exactly one Total Phases field; got ${bodyCounts.length}`);
    assert.match(bodyCounts[0], /^Total Phases:\s*1$/, `field decremented to 1; got ${bodyCounts[0]}`);
  });

  test('#3572: frontmatter-less STATE.md gets the field at content start', (t) => {
    const tmpDir = setupProject(t, '# Bare state\n\nNo fences at all here.\n');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-feature'), { recursive: true });
    const r = runGsdTools('phase remove 2', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.match(after, /^Total Phases:\s*\d+$/m, 'field lands at content start when the whole file is body');
    assert.ok(after.includes('No fences at all here.'), 'original body preserved');
  });

  test('#3572: CRLF STATE.md stays single-block with CRLF preserved', (t) => {
    const tmpDir = setupProject(t, ISSUE_STATE, '\r\n');
    let r = runGsdTools('phase insert 1 "Inserted probe"', tmpDir);
    assert.ok(r.success, `phase insert failed: ${r.error}`);
    r = runGsdTools('phase remove 1.1', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.strictEqual(fenceLineCount(after), 2, `single frontmatter block under CRLF; got ${fenceLineCount(after)}`);
    assert.ok(after.includes('Some prose here that must survive.'), 'body prose preserved');
    assert.match(after, /^Total Phases:\s*\d+\r?$/m, 'count field present in body');
  });

  // Found while implementing #5105: the body field goes after the block the one fence owner
  // finds. A block closed by the lenient `----` (#1882) used to be missed by this writer's own
  // `trim() === '---'` scan, so the field was prepended above the opening fence and the resync
  // stacked a second derived block on top of the original.
  test('#3572: a STATE.md whose block closes with the lenient `----` stays single-block', (t) => {
    const tmpDir = setupProject(t, ISSUE_STATE.replace(/\n---\n\n/, '\n----\n\n'));
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-feature'), { recursive: true });
    const r = runGsdTools('phase remove 2', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(after.startsWith('---\n'), 'opens with the fence');
    assert.strictEqual((after.match(/gsd_state_version/g) || []).length, 1, `exactly one block: ${after.slice(0, 400)}`);
    assert.match(after, /^Total Phases:\s*\d+$/m, 'the count field lives in the body');
    assert.ok(after.includes('Some prose here that must survive.'), 'body prose preserved');
  });

  test('#3572: ROADMAP-only phase removal leaves STATE.md untouched (issue control)', (t) => {
    const tmpDir = setupProject(t);
    const before = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const r = runGsdTools('phase remove 2', tmpDir); // phase 2 has NO directory
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.strictEqual(after, before, 'issue control: removal without a directory must not touch STATE.md');
  });
});

describe('bug #3572 controls and clamps', () => {
  test('#3572 control: phase insert alone leaves STATE.md untouched (issue control #2)', (t) => {
    const tmpDir = createTempProject('gsd-3572-ctl-');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 1: A\n**Goal:** x\n\n### Phase 2: B\n**Goal:** y\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '---\ngsd_state_version: 1.0\nprogress:\n  total_phases: 2\n---\n\n# Project State\n\nBody.\n',
    );
    const before = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const r = runGsdTools('phase insert 1 "Probe"', tmpDir);
    assert.ok(r.success, `phase insert failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.strictEqual(after, before, 'issue control: insert alone must not touch STATE.md');
    t.after(() => cleanup(tmpDir));
  });

  test('#3572 clamp: a stale Total Phases: 0 never decrements to -1 on the next removal', (t) => {
    const tmpDir = createTempProject('gsd-3572-clamp-');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 1: A\n**Goal:** x\n\n### Phase 2: B\n**Goal:** y\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '---\ngsd_state_version: 1.0\nprogress:\n  total_phases: 2\n---\n\n# Project State\n\nTotal Phases: 0\n',
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-b'), { recursive: true });
    const r = runGsdTools('phase remove 2', tmpDir);
    assert.ok(r.success, `phase remove failed: ${r.error}`);
    const after = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.doesNotMatch(after, /Total Phases:\s*-\d+/, 'count must never go negative');
    assert.match(after, /^Total Phases:\s*0$/m, 'stale zero stays clamped at 0');
    t.after(() => cleanup(tmpDir));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3701 — next_phase follows ROADMAP ORDER, not artifact presence.
//
// The successor cascade resolved disk-first: the first phase DIRECTORY above N
// won, and the roadmap scan only ran when the disk found nothing. Directories
// are created lazily, but `phase insert` scaffolds an inserted phase's directory
// immediately — so an inserted decimal was routinely the only directory above N
// and outranked every phase preceding it in the roadmap. The wrong value was
// reported AND persisted to STATE.md, silently.
//
// #3581 fixed the identical defect at `init.progress` and named the rule: "the
// frontier is ROADMAP ORDER, not artifact presence". This call site was outside
// that change's scope.
//
// Most of this block is CONTROLS. The fix promotes the roadmap to decide WHICH
// phase is next while the disk still decides HOW it is spelled, so the failure
// mode of a naive fix is a silent spelling change on every aligned project —
// which is the majority case, and which `alignedTreeKeepsDiskSpelling` catches.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3701 phase complete — next_phase follows roadmap order, not disk', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-3701-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const statePath = () => path.join(tmpDir, '.planning', 'STATE.md');

  function scaffoldPhaseDir(slug) {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', slug), { recursive: true });
  }

  /** Roadmap rows + matching detail headings, so both scan shapes are present. */
  function writeRoadmap(rows) {
    const checklist = rows.map((r) => `- [${r.done ? 'x' : ' '}] **Phase ${r.num}: ${r.name}**${r.inserted ? ' (INSERTED)' : ''} - ${r.name}`);
    const details = rows.map((r) => `### Phase ${r.num}: ${r.name}\n\n**Goal:** ${r.name}`);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## Phases\n\n${checklist.join('\n')}\n\n## Phase Details\n\n${details.join('\n\n')}\n`,
    );
  }

  function writeState(currentPhase) {
    fs.writeFileSync(
      statePath(),
      `---\ngsd_state_version: 1.0\ncurrent_phase: ${currentPhase}\nstatus: executing\n---\n\n# Project State\n`,
    );
  }

  function complete(phase) {
    const result = runVerifiedPhaseComplete(`phase complete ${phase}`, tmpDir);
    assert.ok(result.success, `Command failed: ${result.error || result.output}`);
    return JSON.parse(result.output);
  }

  function frontmatterField(key) {
    const m = fs.readFileSync(statePath(), 'utf-8').match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  }

  // Roadmap 1, 2, 02.1 (INSERTED), 3 — the shape from the report.
  const INSERTED_ROADMAP = [
    { num: '1', name: 'Alpha' },
    { num: '2', name: 'Beta' },
    { num: '02.1', name: 'Inserted Thing', inserted: true },
    { num: '3', name: 'Gamma' },
  ];

  // ── the defect ────────────────────────────────────────────────────────────

  test('insertedDecimalDoesNotOutrankTheRoadmapSuccessor', () => {
    // Directories for 01 and 02.1 only. Phase 2 is next in the roadmap and has
    // no directory — the ordinary state of an unplanned phase.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02.1-inserted-thing');
    writeRoadmap(INSERTED_ROADMAP);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.is_last_phase, false);
    assert.strictEqual(
      output.next_phase,
      '2',
      `roadmap order puts Phase 2 next; the inserted decimal has a directory and must not outrank it (got ${output.next_phase})`,
    );
    assert.strictEqual(output.next_phase_name, 'beta');
  });

  test('theWrongSuccessorIsNotPersistedToStateMd', () => {
    // Independent of the reported value: the defect's real cost is the resume
    // pointer written to STATE.md, which sends the next session to the wrong
    // phase for the whole of the following phase.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02.1-inserted-thing');
    writeRoadmap(INSERTED_ROADMAP);
    writeState(1);

    complete(1);

    assert.strictEqual(
      frontmatterField('current_phase'),
      '2',
      'STATE.md must advance to the roadmap successor, not to the inserted decimal',
    );
  });

  // ── controls: what must not move ──────────────────────────────────────────

  test('alignedTreeKeepsDiskSpelling', () => {
    // THE control for this fix. When roadmap and disk agree, the directory still
    // supplies the spelling: the zero-padded token and the on-disk slug. A fix
    // that merely promoted the roadmap would report `2`/`beta` here instead of
    // `02`/`beta` — a silent output change on every aligned project.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    scaffoldPhaseDir('03-gamma');
    writeRoadmap([{ num: '1', name: 'Alpha' }, { num: '2', name: 'Beta' }, { num: '3', name: 'Gamma' }]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '02', 'the on-disk zero-padded token is the established spelling');
    assert.strictEqual(output.next_phase_name, 'beta');
  });

  test('roadmapSpellingWhenTheSuccessorHasNoDirectory', () => {
    scaffoldPhaseDir('01-alpha');
    writeRoadmap([{ num: '1', name: 'Alpha' }, { num: '2', name: 'Beta' }, { num: '3', name: 'Gamma' }]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '2', 'no directory exists, so the roadmap supplies the spelling too');
    assert.strictEqual(output.next_phase_name, 'beta');
  });

  test('aDecimalThatGenuinelyIsNextIsStillSelected', () => {
    // The mirror of the defect: an over-correction that refused decimals would
    // pass the two tests above and fail here.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    scaffoldPhaseDir('02.1-inserted-thing');
    writeRoadmap([
      { num: '1', name: 'Alpha', done: true },
      { num: '2', name: 'Beta' },
      { num: '02.1', name: 'Inserted Thing', inserted: true },
      { num: '3', name: 'Gamma' },
    ]);
    writeState(2);

    const output = complete(2);
    assert.strictEqual(output.next_phase, '02.1', 'the inserted phase really does follow 2 in roadmap order');
    assert.strictEqual(output.next_phase_name, 'inserted-thing');
  });

  test('completingTheDecimalAdvancesToTheNextWholePhase', () => {
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    scaffoldPhaseDir('02.1-inserted-thing');
    writeRoadmap([
      { num: '1', name: 'Alpha', done: true },
      { num: '2', name: 'Beta', done: true },
      { num: '02.1', name: 'Inserted Thing', inserted: true },
      { num: '3', name: 'Gamma' },
    ]);
    writeState('02.1');

    const output = complete('02.1');
    assert.strictEqual(output.next_phase, '3');
    assert.strictEqual(output.next_phase_name, 'gamma');
  });

  // ── the disk fallback must survive ────────────────────────────────────────

  test('noRoadmapFallsBackToTheDiskScan', () => {
    // Making the roadmap primary must not make it required.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    writeState(1);
    // deliberately no ROADMAP.md

    const output = complete(1);
    assert.strictEqual(output.next_phase, '02', 'with no roadmap the disk is the only resolver');
  });

  test('unparseableRoadmapPhaseRowsFallBackToTheDiskScan', () => {
    // A roadmap that exists but yields no phase rows is the same situation as no
    // roadmap at all, and must degrade the same way.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\nnothing here parses as a phase row\n');
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '02');
  });

  test('lastPhaseStillReportsMilestoneEnd', () => {
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    writeRoadmap([{ num: '1', name: 'Alpha', done: true }, { num: '2', name: 'Beta' }]);
    writeState(2);

    const output = complete(2);
    assert.strictEqual(output.is_last_phase, true);
    assert.strictEqual(output.next_phase, null);
  });

  // ── ordering: phase NUMBERS decide sequence, not row position ─────────────

  test('roadmapRowsOutOfNumericOrderStillResolveTheLowestSuccessor', () => {
    // Review round 2 (blocker). The roadmap scan walks raw text and one global
    // regex sweeps both the checklist and the detail headings, so "first match
    // above N" is a statement about file position, not sequence. Once this scan
    // started deciding the answer, a roadmap listing rows `1, 3, 2` reported
    // next_phase 3 and PERSISTED it — skipping Phase 2 entirely, on an input the
    // pre-fix code got right because the disk scan is numerically sorted.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    writeRoadmap([
      { num: '1', name: 'Alpha' },
      { num: '3', name: 'Gamma' },
      { num: '2', name: 'Beta' },
    ]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '02', `Phase 2 is the lowest above 1 regardless of row position (got ${output.next_phase})`);
    assert.strictEqual(output.next_phase_name, 'beta');
  });

  test('detailHeadingOrderDoesNotOverrideNumericOrder', () => {
    // The checklist and the `## Phase Details` headings are swept by the same
    // regex, so a details section ordered differently from the checklist is a
    // second way row position could win.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap', '', '## Phases', '',
        '- [ ] **Phase 1: Alpha** - Alpha',
        '- [ ] **Phase 2: Beta** - Beta',
        '- [ ] **Phase 3: Gamma** - Gamma',
        '', '## Phase Details', '',
        '### Phase 3: Gamma', '', '**Goal:** Gamma', '',
        '### Phase 1: Alpha', '', '**Goal:** Alpha', '',
        '### Phase 2: Beta', '', '**Goal:** Beta', '',
      ].join('\n'),
    );
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '02');
  });

  test('outOfOrderRowsWithNoDirectoryStillResolveNumerically', () => {
    // Same rule on the roadmap-only path, where no disk answer exists to mask a
    // document-order mistake.
    scaffoldPhaseDir('01-alpha');
    writeRoadmap([
      { num: '1', name: 'Alpha' },
      { num: '3', name: 'Gamma' },
      { num: '2', name: 'Beta' },
    ]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '2');
    assert.strictEqual(output.next_phase_name, 'beta');
  });

  test('anInsertedDecimalListedOutOfOrderDoesNotWin', () => {
    // The two hazards together: rows out of sequence AND an inserted decimal
    // holding the only directory above N.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02.1-inserted-thing');
    writeRoadmap([
      { num: '1', name: 'Alpha' },
      { num: '3', name: 'Gamma' },
      { num: '02.1', name: 'Inserted Thing', inserted: true },
      { num: '2', name: 'Beta' },
    ]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '2');
  });

  // ── sentinels and the #2028 stage this change does not touch ──────────────

  test('sentinelBacklogAndDraftPhasesAreNeverSelected', () => {
    // Both scans skip sentinels (#2786 / #3185 / #2949). Whichever one is
    // primary, that must still hold.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('999.1-backlog-item');
    scaffoldPhaseDir('0.1-draft-item');
    writeRoadmap([
      { num: '1', name: 'Alpha' },
      { num: '2', name: 'Beta' },
      { num: '999.1', name: 'Backlog Item' },
      { num: '0.1', name: 'Draft Item' },
    ]);
    writeState(1);

    const output = complete(1);
    assert.strictEqual(output.next_phase, '2', 'sentinel phases are not the frontier');
  });

  test('lowestOutstandingOverrideStillWins', () => {
    // Independence: the #2028 stage-3 override answers a different question — is
    // a LOWER phase still outstanding — and is untouched by this change.
    scaffoldPhaseDir('01-alpha');
    scaffoldPhaseDir('02-beta');
    scaffoldPhaseDir('03-gamma');
    writeRoadmap([
      { num: '1', name: 'Alpha' }, // still unchecked — outstanding
      { num: '2', name: 'Beta' },
      { num: '3', name: 'Gamma' },
    ]);
    writeState(2);

    const output = complete(2);
    assert.strictEqual(
      output.next_phase,
      '1',
      'a lower outstanding phase still overrides the positional successor (#2028)',
    );
  });
});

// ─── #3982: phase.complete must not pick an archived details-block phase ─────

describe('bug #3982: archived details leak into lowest-outstanding scan', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-3982-'));
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '20-first-thing'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '---', 'milestone: v0.3', 'current_phase: 20', '---', '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '### 🚧 v0.3 — Third Milestone (Phases 20-22) — ACTIVE', '',
      '- [x] **Phase 20: First Thing** - does the first thing.',
      '- [ ] **Phase 21: Second Thing** - does the second thing.',
      '- [ ] **Phase 22: Third Thing** - does the third thing.',
      '',
      '<details>',
      '<summary>✅ v0.2 Second Milestone (Phases 10-12) — ARCHIVED</summary>', '',
      '- [ ] **Phase 10: Never Finished** - was left unchecked when v0.2 closed.',
      '- [x] **Phase 11: Done Thing** - completed.',
      '- [x] **Phase 12: Other Done Thing** - completed.',
      '',
      '</details>', '',
    ].join('\n'));
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '20-first-thing');
    fs.writeFileSync(path.join(phaseDir, '20-01-PLAN.md'), [
      '---', 'phase: 20-first-thing', 'plan: 01', '---', '',
      '<objective>Do the first thing.</objective>', '',
    ].join('\n'));
    fs.writeFileSync(path.join(phaseDir, '20-01-SUMMARY.md'), [
      '---', 'phase: 20-first-thing', 'plan: 01', 'status: complete', '---', '',
      'Done.', '',
    ].join('\n'));
  });

  afterEach(() => { cleanup(tmpDir); });

  test('phase complete 20 advances to 21, not the archived range', () => {
    const out = runPhaseComplete(tmpDir, { phase: '20', tolerateExit: true });
    const payload = JSON.parse(out.slice(out.indexOf('{')));
    assert.strictEqual(payload.next_phase, '21',
      'completing phase 20 must advance to the real next phase 21 (#3982)');
    assert.notStrictEqual(payload.next_phase, '10',
      'an archived milestone\'s unchecked phase must never win the lowest-outstanding scan (#3982)');
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(!/current_phase:\s*10(\s|$)/m.test(state),
      `STATE.md current_phase must not jump backwards into the archived range; got: ${state}`);
  });
});

// ── #4699 — next_phase must skip phases whose roadmap checkbox is [x] ────────
// Out-of-order completion (a reopened phase finished after later phases
// shipped) used to persist the already-complete phase as next_phase /
// STATE.md current_phase: both next-phase scans select the numerically lowest
// phase above N without consulting completion state. Roadmap checkbox state
// is the completion rule (#2028) — an [x] phase is never "next".

describe('phase complete skips already-complete phases as next_phase (#4699)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4699-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeRoadmap({ thirdBox = '[x]', fourthBox = '[ ]' } = {}) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Phases

- [x] **Phase 1: One** - Goal one
- [ ] **Phase 2: Two** - Goal two
- ${thirdBox} **Phase 3: Three** - Goal three
- ${fourthBox} **Phase 4: Four** - Goal four

### Phase 1: One
**Goal**: Goal one

### Phase 2: Two
**Goal**: Goal two

### Phase 3: Three
**Goal**: Goal three

### Phase 4: Four
**Goal**: Goal four
`,
    );
  }

  function scaffoldPhaseDir(n, slug) {
    const padded = String(n).padStart(2, '0');
    const dir = path.join(tmpDir, '.planning', 'phases', `${padded}-${slug}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan');
    fs.writeFileSync(path.join(dir, `${padded}-01-SUMMARY.md`), '# Summary');
    fs.writeFileSync(
      path.join(dir, `${padded}-VERIFICATION.md`),
      ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'),
    );
  }

  function writeMinimalState() {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n**Current Phase:** 2\n**Status:** In progress\n',
    );
  }

  test('completing phase 2 out of order skips the already-complete phase 3 (#4699)', () => {
    writeRoadmap();
    writeMinimalState();
    scaffoldPhaseDir(1, 'one');
    scaffoldPhaseDir(2, 'two');
    scaffoldPhaseDir(3, 'three');

    const result = runGsdTools('phase complete 2', tmpDir);
    const output = JSON.parse(result.output);
    assert.equal(output.next_phase, '4',
      'next_phase must skip the already-[x] phase 3 and select the outstanding phase 4');
    assert.equal(output.is_last_phase, false);
    // #4699's actual harm was persistence: STATE.md used to carry the
    // already-complete phase as current_phase.
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.doesNotMatch(state, /current_phase:\s*3(\s|$)/m,
      'STATE.md must not carry the already-complete phase as current_phase');
  });

  test('all later phases already [x] completes the milestone tail (#4699 corner)', () => {
    writeRoadmap({ fourthBox: '[x]' });
    writeMinimalState();
    scaffoldPhaseDir(1, 'one');
    scaffoldPhaseDir(2, 'two');
    scaffoldPhaseDir(3, 'three');

    const result = runGsdTools('phase complete 2', tmpDir);
    const output = JSON.parse(result.output);
    assert.equal(output.is_last_phase, true,
      'when every phase above N is already [x], completing N is the milestone tail');
    assert.equal(output.next_phase, null);
  });

  test('uppercase [X] checkboxes are recognized as complete (#4699)', () => {
    writeRoadmap({ thirdBox: '[X]' });
    writeMinimalState();
    scaffoldPhaseDir(1, 'one');
    scaffoldPhaseDir(2, 'two');
    scaffoldPhaseDir(3, 'three');

    const result = runGsdTools('phase complete 2', tmpDir);
    const output = JSON.parse(result.output);
    assert.equal(output.next_phase, '4', '[X] is a complete checkbox, case-insensitively');
  });

  test('checkbox completion matches phase numbers across zero-padding (#4699)', () => {
    // Roadmap spells the phase without padding; the directory carries the
    // zero-padded token — comparePhaseNum must dedupe them in the complete set.
    writeRoadmap({ thirdBox: '[x]' });
    writeMinimalState();
    scaffoldPhaseDir(1, 'one');
    scaffoldPhaseDir(2, 'two');
    scaffoldPhaseDir(3, 'three');

    const result = runGsdTools('phase complete 2', tmpDir);
    const output = JSON.parse(result.output);
    assert.equal(output.next_phase, '4');
  });

  test('an outstanding phase 3 (unchecked) is still selected — negative control (#4699)', () => {
    writeRoadmap({ thirdBox: '[ ]' });
    writeMinimalState();
    scaffoldPhaseDir(1, 'one');
    scaffoldPhaseDir(2, 'two');
    scaffoldPhaseDir(3, 'three');

    const result = runGsdTools('phase complete 2', tmpDir);
    const output = JSON.parse(result.output);
    assert.equal(output.next_phase, '03',
      'without the fix scope change: an unchecked phase 3 stays a valid candidate (disk spelling wins)');
  });
});


// ─── #4972: phase complete names a verify:post audit that never closed ───────
//
// security (SECURITY.md) and nyquist (VALIDATION.md) register `verify:post`
// STEPS with `onError: "halt"`, but a step is advisory by construction, so the
// phase used to close with the audit unrun and `warnings: []`. The check is
// advisory on the same `warnings[]` channel as #2572; the gate at `ship:pre`
// stays the enforced one.
describe('#4972: phase complete warns when an active verify:post audit is missing or unresolved', () => {
  function build(tmpDirConfig) {
    const { tmpDir } = build2572SummaryArtifactFixture();
    if (tmpDirConfig) {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(tmpDirConfig));
    }
    return tmpDir;
  }
  const phase2 = (tmpDir) => path.join(tmpDir, '.planning', 'phases', '02-clean');
  const complete = (tmpDir) => {
    const result = runVerifiedPhaseComplete(['phase', 'complete', '2'], tmpDir);
    assert.ok(result.success, `phase complete failed: ${result.error}`);
    return JSON.parse(result.output);
  };
  const auditWarnings = (parsed) => (parsed.warnings || []).filter((w) => /#4972/.test(w));

  test('#4972-1: no SECURITY.md and no VALIDATION.md -> both audits are named, completion still succeeds', () => {
    const tmpDir = build({ workflow: { security_enforcement: true, nyquist_validation: true } });
    try {
      const parsed = complete(tmpDir);
      const w = auditWarnings(parsed);
      assert.ok(w.some((x) => x.startsWith('SECURITY.md: missing')), JSON.stringify(parsed.warnings));
      assert.ok(w.some((x) => x.startsWith('VALIDATION.md: missing')), JSON.stringify(parsed.warnings));
      assert.strictEqual(parsed.has_warnings, true);
      assert.strictEqual(parsed.completed_phase, '2', 'advisory only — the close is not refused');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#4972-2: VALIDATION.md still draft and SECURITY.md with open threats are named', () => {
    const tmpDir = build({ workflow: { security_enforcement: true, nyquist_validation: true } });
    try {
      fs.writeFileSync(path.join(phase2(tmpDir), '02-VALIDATION.md'), '---\nstatus: draft\n---\n\n# Validation\n');
      fs.writeFileSync(path.join(phase2(tmpDir), '02-SECURITY.md'), '---\nstatus: verified\nthreats_open: 2\n---\n\n# Security\n');
      const w = auditWarnings(complete(tmpDir));
      assert.ok(w.some((x) => x.startsWith('02-VALIDATION.md: status is still draft')), JSON.stringify(w));
      assert.ok(w.some((x) => x.startsWith('02-SECURITY.md: 2 threat(s) still open')), JSON.stringify(w));
      assert.ok(!w.some((x) => x.includes('missing')), 'present files are not reported missing');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#4972-3: closed audits (any non-draft status, zero open threats) add no warning', () => {
    const tmpDir = build({ workflow: { security_enforcement: true, nyquist_validation: true } });
    try {
      fs.writeFileSync(path.join(phase2(tmpDir), '02-VALIDATION.md'), '---\nstatus: validated\n---\n\n# Validation\n');
      fs.writeFileSync(path.join(phase2(tmpDir), '02-SECURITY.md'), '---\nstatus: secured\nthreats_open: 0\n---\n\n# Security\n');
      assert.deepStrictEqual(auditWarnings(complete(tmpDir)), []);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#4972-4: a capability that is switched off is not audited', () => {
    const tmpDir = build({ workflow: { security_enforcement: false, nyquist_validation: false } });
    try {
      assert.deepStrictEqual(auditWarnings(complete(tmpDir)), []);
    } finally {
      cleanup(tmpDir);
    }
  });
});

// #5186: custom IDs written by phase.add must resolve through every reader.
describe('custom phase add-then-resolve regressions (#5186)', () => {
  const {
    createCustomPhaseProject, runCustomPhaseCommand, addCustomPhase: add,
    seedCustomPhaseDirectory: existingCustomDirectory,
  } = require('./helpers.cjs');
  function fixture(code) {
    return createCustomPhaseProject(code, 'custom',
      '# Roadmap\n\n## Milestone v1.0: Test\n\n## Phases\n\n### Phase INITIAL: Initial\n\n**Goal:** Setup\n');
  }
  const query = (cwd, args) => runCustomPhaseCommand(cwd, ['query', ...args]);

  for (const code of ['CCM', null]) {
    test(`find-phase resolves a newly added custom ID with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const dir = add(cwd, 'PRODUCT-BOUNDARY', 'Product Boundary', code);
        const found = query(cwd, ['find-phase', 'PRODUCT-BOUNDARY']);
        assert.equal(found.found, true);
        assert.equal(found.directory, dir);
        assert.equal(found.phase_number, 'PRODUCT-BOUNDARY');
        assert.equal(found.phase_name, 'product-boundary');
        // Full directory basenames remain valid handles alongside phase IDs.
        assert.equal(query(cwd, ['find-phase', path.basename(dir)]).directory, dir);
      } finally { cleanup(cwd); }
    });

    test(`init.plan-phase agrees with expected_phase_dir for custom ID with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const dir = add(cwd, 'PRODUCT-BOUNDARY', 'Product Boundary', code);
        const init = query(cwd, ['init.plan-phase', 'PRODUCT-BOUNDARY']);
        assert.equal(init.phase_dir, path.join(cwd, dir).split(path.sep).join('/'));
        assert.equal(init.phase_dir, init.expected_phase_dir);
      } finally { cleanup(cwd); }
    });

    for (const id of ['PRODUCT-BOUNDARY', 'SETUP-2']) {
      test(`roadmap.update-plan-progress ticks custom ID ${id} with project code ${code} (#5186)`, () => {
        const cwd = fixture(code);
        try {
          const dir = add(cwd, id, 'Product Boundary', code);
          const plan = `${id}-01`;
          fs.writeFileSync(path.join(cwd, dir, `${plan}-PLAN.md`),
            `---\nphase: ${id}\nplan: 01\nwave: 1\n---\n# Plan\n`);
          fs.writeFileSync(path.join(cwd, dir, `${plan}-SUMMARY.md`), '---\nstatus: complete\n---\n# Summary\n');
          fs.writeFileSync(path.join(cwd, dir, `${id}-VERIFICATION.md`),
            '---\nstatus: passed\n---\n# Verification\n');
          const roadmap = path.join(cwd, '.planning', 'ROADMAP.md');
          fs.writeFileSync(roadmap, fs.readFileSync(roadmap, 'utf8').replace('- [ ] TBD', '- TBD'));
          fs.appendFileSync(roadmap, `\n- [ ] **Phase ${id}: Product Boundary**\n- [ ] ${plan}: Build boundary\n`);
          query(cwd, ['roadmap.update-plan-progress', id, plan, 'complete']);
          const analyzed = query(cwd, ['roadmap.analyze']).phases.find(phase => phase.number === id);
          assert.equal(analyzed.roadmap_complete, true);
          const section = query(cwd, ['roadmap.get-phase', id]).section;
          const bullets = require('../gsd-core/bin/lib/markdown-sectionizer.cjs').iterateBullets(section);
          assert.equal(bullets.find(bullet => bullet.text === `${plan}: Build boundary`).checked, true);
        } finally { cleanup(cwd); }
      });
    }

    test(`custom ID prefixes and slug collisions resolve independently with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const cases = [
          ['SETUP', 'Two'], ['SETUP-2', 'Setup'],
          ['BUILD', 'Extra Widget Other'], ['BUILD-EXTRA', 'Widget'],
          ['mixed.id+tag', 'Mixed Case'],
        ];
        const dirs = cases.map(([id, title]) => existingCustomDirectory(cwd, id, title, code));
        for (const [i, [id]] of cases.entries()) {
          const found = query(cwd, ['find-phase', id]);
          assert.equal(found.found, true, id);
          assert.equal(found.directory, dirs[i], id);
        }
        assert.equal(query(cwd, ['find-phase', 'PRODUCT']).found, false);
      } finally { cleanup(cwd); }
    });
  }

  for (const code of ['CCM', null]) {
    test(`custom directory survives a renamed roadmap title with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const dir = add(cwd, 'PRODUCT-BOUNDARY', 'Product Boundary', code);
        const roadmap = path.join(cwd, '.planning', 'ROADMAP.md');
        fs.writeFileSync(roadmap, fs.readFileSync(roadmap, 'utf8').replace(
          'Phase PRODUCT-BOUNDARY: Product Boundary', 'Phase PRODUCT-BOUNDARY: Renamed Boundary'));
        assert.equal(query(cwd, ['find-phase', 'PRODUCT-BOUNDARY']).directory, dir);
        assert.equal(query(cwd, ['init.plan-phase', 'PRODUCT-BOUNDARY']).phase_dir,
          path.join(cwd, dir).split(path.sep).join('/'));
      } finally { cleanup(cwd); }
    });

    test(`custom directory and independently expected path can diverge with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const dir = add(cwd, 'PRODUCT-BOUNDARY', 'Product Boundary', code);
        const moved = dir.replace('-product-boundary', '-different-slug');
        fs.renameSync(path.join(cwd, dir), path.join(cwd, moved));
        const init = query(cwd, ['init.plan-phase', 'PRODUCT-BOUNDARY']);
        assert.equal(init.phase_dir, path.join(cwd, moved).split(path.sep).join('/'));
        assert.equal(init.expected_phase_dir, path.join(cwd, dir).split(path.sep).join('/'));
        assert.notEqual(init.phase_dir, init.expected_phase_dir);
      } finally { cleanup(cwd); }
    });

    test(`archived custom IDs resolve without current roadmap headings with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const dir = add(cwd, 'PRODUCT-BOUNDARY', 'Product Boundary', code);
        const archive = path.join(cwd, '.planning', 'milestones', 'v1.0-phases');
        fs.mkdirSync(archive, { recursive: true });
        const archived = path.join(archive, path.basename(dir));
        fs.renameSync(path.join(cwd, dir), archived);
        fs.writeFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase NEXT: Next\n');
        assert.equal(query(cwd, ['find-phase', 'PRODUCT-BOUNDARY']).directory,
          path.relative(cwd, archived).split(path.sep).join('/'));
        const init = query(cwd, ['init.plan-phase', 'PRODUCT-BOUNDARY']);
        assert.equal(init.phase_dir, archived.split(path.sep).join('/'));
      } finally { cleanup(cwd); }
    });

    test(`directory IDs disambiguate SETUP from SETUP-2 without headings with project code ${code} (#5186)`, () => {
      const cwd = fixture(code);
      try {
        const short = add(cwd, 'SETUP', 'Initial Setup', code);
        const long = existingCustomDirectory(cwd, 'SETUP-2', 'Second Setup', code);
        fs.writeFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), '# Roadmap\n');
        const locator = require('../gsd-core/bin/lib/phase-locator.cjs');
        // Exercise the production context: no injected identity hints.
        const locate = id => locator.findPhaseInternal(stubProjectContext(cwd), id);
        assert.equal(locate('SETUP').directory, short);
        assert.equal(locate('SETUP-2').directory, long);
        cleanup(path.join(cwd, short));
        assert.equal(locate('SETUP'), null);
      } finally { cleanup(cwd); }
    });
  }

  test('roadmap IDs disambiguate lowercase custom prefixes (#5186)', () => {
    const cwd = fixture('CCM');
    try {
      const short = add(cwd, 'setup', 'Initial Setup', 'CCM');
      const long = existingCustomDirectory(cwd, 'setup-extra', 'Final Setup', 'CCM');
      assert.equal(query(cwd, ['find-phase', 'setup']).directory, short);
      assert.equal(query(cwd, ['find-phase', 'setup-extra']).directory, long);
    } finally { cleanup(cwd); }
  });

  test('custom naming preserves unmarked legacy directory resolution (#5186)', () => {
    const cwd = fixture('CCM');
    try {
      for (const [id, directory] of [['3', 'CCM-03-numeric'], ['3A', 'CCM-03A-numeric'], ['3.2', 'CCM-03.2-numeric']]) {
        fs.mkdirSync(path.join(cwd, '.planning', 'phases', directory));
        assert.equal(query(cwd, ['find-phase', id]).directory, `.planning/phases/${directory}`);
        assert.equal(query(cwd, ['find-phase', directory]).directory, `.planning/phases/${directory}`);
      }
      const bracketDir = path.join(cwd, '.planning', 'phases', 'GSD.02-05-setup');
      fs.mkdirSync(bracketDir, { recursive: true });
      const located = require('../gsd-core/bin/lib/phase-locator.cjs').findPhaseInternal(stubProjectContext(cwd), 'GSD.02-05', 'bracket');
      assert.equal(located.directory, '.planning/phases/GSD.02-05-setup');
      // An explicit bracket lookup shapes the result with the bracket grammar
      // (#4304), even when the project's naming is custom.
      assert.equal(located.phase_number, '05');
      assert.equal(located.phase_name, 'setup');
      assert.equal(located.phase_slug, 'setup');
    } finally { cleanup(cwd); }
  });

  test('fast-check custom phase add-then-resolve round trip (#5186)', () => {
    // Zero-leading tokens belong to the readers' reserved backlog range;
    // refusal cases live in custom-phase-readers. Keep 1-9 and lowercase here.
    const word = fc.tuple(
      fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz123456789'),
      fc.array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'), { minLength: 1, maxLength: 7 }),
    ).map(([head, tail]) => head + tail.join(''));
    fc.assert(fc.property(word, word, fc.boolean(), fc.tuple(fc.constantFrom('2024', '3', 'Property', 'a2'), fc.constantFrom('roadmap', 'steps', 'Boundary')).map(words => words.join(' ')), (head, tail, prefixed, title) => {
      const code = prefixed ? 'CCM' : null;
      const cwd = fixture(code);
      try {
        const id = `${head}-${tail}`;
        const dir = add(cwd, id, title, code);
        const found = query(cwd, ['find-phase', id]);
        assert.equal(found.found, true, id);
        assert.equal(found.directory, dir);
      } finally { cleanup(cwd); }
    }), { numRuns: 30, seed: 5186, examples: [['2FA', 'bc', false, '2024 roadmap'], ['ab', 'cd', true, '3 steps']] });
  });
});

// #5165: milestone-grouped roadmaps — scoped progress, phase.complete re-runs, write-scoped
// Markdown normalization at the ROADMAP/STATE seam, and ship tracking.
{
  const ROADMAP_HEAD = `# Roadmap: Demo

  ## Milestones

  - ✅ **v1.0 MVP** - Phases 1-2 (shipped 2026-09-01)
  - 🚧 **v1.1 Next** - Phases 3-5 (in progress)

  ## Phases

  <details>
  <summary>✅ v1.0 MVP (Phases 1-2) - SHIPPED 2026-09-01</summary>

  ### Phase 1: One
  **Goal**: one
  **Plans**: 1 plan

  ### Phase 2: Two
  **Goal**: two
  **Plans**: 1 plan

  </details>

  ### 🚧 v1.1 Next (In Progress)

  **Milestone Goal:** next
  `;

  // The fixture templates below are indented two spaces to sit inside this block.
  const dedent = (text) => text.replace(/^ {2}/gm, '');

  function roadmapText({ box3 = 'x', box4 = ' ' } = {}) {
    return dedent(`${ROADMAP_HEAD}
  - [${box3}] **Phase 3: Three** - three${box3 === 'x' ? ' (completed 2026-09-20)' : ''}
  - [${box4}] **Phase 4: Four** - four${box4 === 'x' ? ' (completed 2026-09-25)' : ''}
  - [ ] **Phase 04.1: Hotfix** - hotfix (INSERTED)
  - [ ] **Phase 5: Five** - five

  #### Phase 3: Three
  **Goal**: three
  **Plans**: 1/1 plans complete

  #### Phase 4: Four
  **Goal**: four
  **Success Criteria**:
    1. it works
  **Plans**: 1 plan

  #### Phase 04.1: Hotfix (INSERTED)
  **Goal**: hotfix
  **Plans**: TBD

  #### Phase 5: Five
  **Goal**: five
  **Plans**: TBD

  ## Progress

  | Phase | Milestone | Plans Complete | Status | Completed |
  |-------|-----------|----------------|--------|-----------|
  | 1. One | v1.0 | 1/1 | Complete | 2026-08-20 |
  | 2. Two | v1.0 | 1/1 | Complete | 2026-09-01 |
  | 3. Three | v1.1 | 1/1 | ${box3 === 'x' ? 'Complete   ' : 'In progress'} | ${box3 === 'x' ? '2026-09-20' : '-'} |
  | 4. Four | v1.1 | 0/1 | In progress | - |
  | 04.1. Hotfix | v1.1 | 0/0 | Not started | - |
  | 5. Five | v1.1 | 0/0 | Not started | - |
  `);
  }

  function stateText({ currentPhase = '4', name = 'Four' } = {}) {
    return dedent(`---
  gsd_state_version: '1.0'
  milestone: v1.1
  milestone_name: Next
  status: executing
  progress:
    total_phases: 4
    completed_phases: 1
    total_plans: 2
    completed_plans: 2
    percent: 25
  ---

  # Project State

  ## Current Position

  Phase: ${currentPhase} of 4 (${name})
  Plan: 1 of 1 in current phase
  Status: In progress
  Last activity: 2026-10-01 — Plan 04-01 complete

  Progress: [██░░░░░░░░] 25%

  ## Session Continuity

  Last session: 2026-10-01T00:00:00.000Z
  Stopped at: Plan 04-01 complete
  Resume file: None
  `);
  }

  function gsd(cwd, ...args) {
    const r = runGsdToolsCaptured(['query', ...args], cwd, isolatedEnv({ home: cwd }));
    assert.equal(r.exitCode, 0, `gsd ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  }

  function git(cwd, ...args) {
    gitOrThrow(args, { cwd });
  }

  /** A project whose phases 1-2 are shipped (dirs still on disk) and 3-4 verified. */
  function makeProject({ roadmap = roadmapText(), state = stateText() } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5165-'));
    const phases = path.join(dir, '.planning', 'phases');
    const dirs = [['01-one', '01'], ['02-two', '02'], ['03-three', '03'], ['04-four', '04']];
    for (const [d, n] of dirs) {
      fs.mkdirSync(path.join(phases, d), { recursive: true });
      const fm = `---\nphase: ${n}\nplan: 01\n---\n# x\n`;
      fs.writeFileSync(path.join(phases, d, `${n}-01-PLAN.md`), fm);
      fs.writeFileSync(path.join(phases, d, `${n}-01-SUMMARY.md`), fm);
      fs.writeFileSync(path.join(phases, d, `${n}-VERIFICATION.md`), `---\nphase: ${n}\nstatus: passed\n---\n# Verification\n`);
    }
    fs.mkdirSync(path.join(phases, '04.1-hotfix'), { recursive: true });
    fs.writeFileSync(path.join(phases, '04.1-hotfix', '04.1-CONTEXT.md'), '# context\n');
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), state);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'base');
    // Prime STATE once with a write that changes no value, so later diffs leave
    // out gsd-core's own one-time re-derivation.
    gsd(dir, 'state.record-session', '--stopped-at', 'Plan 04-01 complete', '--resume-file', 'None');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'primed');
    return dir;
  }

  const read = (dir, file) => fs.readFileSync(path.join(dir, '.planning', file), 'utf8');
  const field = (text, re) => (text.match(re) || [])[1];
  const percentOf = (state) => Number(field(state, /^ {2}percent: (\d+)/m));
  const completedOf = (state) => Number(field(state, /^ {2}completed_phases: (\d+)/m));
  const barOf = (state) => field(state, /^Progress: (.*)$/m);

  /** STATE.md with provenance-only lines removed, for no-op comparisons. */
  const withoutTimestamps = (s) => s
    .replace(/^last_updated:.*$/m, '')
    .replace(/^state_head:.*$/m, '')
    .replace(/^Last session:.*$/m, '');



  describe('#5165 phase.complete on a milestone-grouped roadmap', () => {
    test('R1: completed_phases, percent and the body bar count the current milestone and survive a resyncing write', () => {
      const dir = makeProject();
      try {
        gsd(dir, 'phase.complete', '4');
        const afterComplete = read(dir, 'STATE.md');
        assert.equal(completedOf(afterComplete), 2, 'Phases 3 and 4 of v1.1, not the v1.0 rows');
        assert.equal(percentOf(afterComplete), 50);
        assert.equal(barOf(afterComplete), '[█████░░░░░] 50%');

        gsd(dir, 'state.record-session', '--stopped-at', 'X', '--resume-file', 'Y');
        const afterSession = read(dir, 'STATE.md');
        assert.equal(completedOf(afterSession), 2);
        assert.equal(percentOf(afterSession), 50, 'record-session must not move what phase.complete wrote');
        assert.equal(barOf(afterSession), '[█████░░░░░] 50%');
      } finally {
        cleanup(dir);
      }
    });

    test('R1 control: state.record-session alone counts only the current milestone', () => {
      const dir = makeProject({ roadmap: roadmapText({ box3: ' ' }) });
      try {
        gsd(dir, 'state.record-session', '--stopped-at', 'a', '--resume-file', 'b');
        const state = read(dir, 'STATE.md');
        assert.ok(completedOf(state) <= 2, `v1.0 rows must not floor the counter (got ${completedOf(state)})`);
      } finally {
        cleanup(dir);
      }
    });

    test('R2: re-completing an already-complete phase while STATE is past it changes no STATE field and does not re-pad the cell', () => {
      const dir = makeProject();
      try {
        const stateBefore = read(dir, 'STATE.md');
        const roadmapBefore = read(dir, 'ROADMAP.md');
        gsd(dir, 'phase.complete', '3');
        assert.equal(withoutTimestamps(read(dir, 'STATE.md')), withoutTimestamps(stateBefore));
        assert.equal(read(dir, 'ROADMAP.md'), roadmapBefore, 'the Complete cell and every other region stay byte-identical');
      } finally {
        cleanup(dir);
      }
    });

    test('R2e: a phase complete only in the Progress table (box unchecked) is no-op for STATE when STATE is past it', () => {
      const roadmap = roadmapText({ box3: ' ' })
        .replace('| 3. Three | v1.1 | 1/1 | In progress | - |', '| 3. Three | v1.1 | 1/1 | Complete | 2026-09-20 |');
      assert.match(roadmap, /\| 3\. Three \| v1\.1 \| 1\/1 \| Complete \|/, 'fixture: row reads Complete');
      assert.match(roadmap, /^- \[ \] \*\*Phase 3: Three\*\*/m, 'fixture: box unchecked');
      const dir = makeProject({ roadmap });
      try {
        const stateBefore = read(dir, 'STATE.md');
        gsd(dir, 'phase.complete', '3');
        assert.equal(withoutTimestamps(read(dir, 'STATE.md')), withoutTimestamps(stateBefore));
        assert.doesNotMatch(read(dir, 'STATE.md'), /^Stopped at: Phase 3 complete/m);
      } finally {
        cleanup(dir);
      }
    });

    test('R1b: with no milestone in STATE frontmatter the body bar and frontmatter progress still count the ROADMAP milestone', () => {
      const state = stateText().replace(/^ *milestone: v1\.1\n/m, '');
      assert.doesNotMatch(state, /^ *milestone: /m, 'fixture: no milestone key');
      const dir = makeProject({ state });
      try {
        gsd(dir, 'phase.complete', '4');
        const state = read(dir, 'STATE.md');
        assert.equal(percentOf(state), 50);
        assert.equal(barOf(state), '[█████░░░░░] 50%', 'body counter and frontmatter percent agree');
        // parity: a later resyncing write resolves the milestone the same way
        gsd(dir, 'state.record-session', '--stopped-at', 'X', '--resume-file', 'Y');
        const resynced = read(dir, 'STATE.md');
        assert.equal(percentOf(resynced), 50);
        assert.equal(completedOf(resynced), completedOf(state));
        assert.equal(barOf(resynced), barOf(state));
      } finally {
        cleanup(dir);
      }
    });

    test('R2: a second consecutive phase.complete is a no-op for STATE and ROADMAP', () => {
      const dir = makeProject();
      try {
        gsd(dir, 'phase.complete', '4');
        const state = read(dir, 'STATE.md');
        const roadmap = read(dir, 'ROADMAP.md');
        gsd(dir, 'phase.complete', '4');
        assert.equal(withoutTimestamps(read(dir, 'STATE.md')), withoutTimestamps(state));
        assert.equal(read(dir, 'ROADMAP.md'), roadmap);
      } finally {
        cleanup(dir);
      }
    });

    test('R2b: completing the current phase still transitions position, plan and stopped-at', () => {
      const dir = makeProject();
      try {
        gsd(dir, 'phase.complete', '4');
        const state = read(dir, 'STATE.md');
        assert.match(state, /^current_phase: "?04\.1"?$/m, 'advances to the next phase');
        assert.match(state, /^Stopped at: Phase 4 complete/m);
        assert.match(state, /^Status: Ready to plan/m);
      } finally {
        cleanup(dir);
      }
    });

    test('R2c: a hand-flipped [x] box with STATE still AT the phase still transitions', () => {
      const roadmap = roadmapText({ box4: 'x' });
      const dir = makeProject({ roadmap });
      try {
        gsd(dir, 'phase.complete', '4');
        assert.match(read(dir, 'STATE.md'), /^Stopped at: Phase 4 complete/m);
      } finally {
        cleanup(dir);
      }
    });

    test('R2d: an unchecked phase STATE has moved past (out-of-order completion) still transitions', () => {
      const dir = makeProject({ roadmap: roadmapText({ box3: ' ' }) });
      try {
        gsd(dir, 'phase.complete', '3');
        assert.match(read(dir, 'ROADMAP.md'), /^- \[x\] \*\*Phase 3: Three\*\*/m, 'the box is checked');
        assert.match(read(dir, 'STATE.md'), /^Stopped at: Phase 3 complete/m, 'a first-time completion writes its transition');
      } finally {
        cleanup(dir);
      }
    });

    test('R3: the ROADMAP phase.complete writes differs from its input only at the checkbox, the Plans line and the progress row', () => {
      const dir = makeProject();
      try {
        const before = read(dir, 'ROADMAP.md').split('\n');
        gsd(dir, 'phase.complete', '4');
        const after = read(dir, 'ROADMAP.md').split('\n');
        assert.equal(after.length, before.length, 'no blank line is added anywhere');
        const changed = after.map((line, i) => (line === before[i] ? null : line)).filter((l) => l !== null);
        assert.equal(changed.length, 3, `changed lines: ${JSON.stringify(changed)}`);
        assert.match(changed[0], /^- \[x\] \*\*Phase 4: Four\*\*/);
        assert.match(changed[1], /^\*\*Plans\*\*: 1\/1 plans complete/);
        assert.match(changed[2], /^\| 4\. Four \| v1\.1 \| 1\/1 \| Complete/);
      } finally {
        cleanup(dir);
      }
    });
  });



  describe('#5165 ship tracking', () => {
    test('the activity line keeps its description and frontmatter status stays put', () => {
      const dir = makeProject();
      try {
        gsd(dir, 'phase.complete', '4');
        const statusBefore = field(read(dir, 'STATE.md'), /^status: (.*)$/m);
        gsd(dir, 'state.update', 'Last Activity', '2026-10-02 -- Phase 4 shipped as PR #7');
        const state = read(dir, 'STATE.md');
        assert.match(state, /^last_activity_desc: .*Phase 4 shipped as PR #7/m);
        assert.match(state, /^Last activity: .*Phase 4 shipped as PR #7/m);
        assert.equal(field(state, /^status: (.*)$/m), statusBefore, 'status is not written by the ship step');
        assert.equal(JSON.parse(gsd(dir, 'state.validate')).valid, true);
      } finally {
        cleanup(dir);
      }
    });

    test('normalizeStateStatus still passes unrecognised prose through verbatim (unchanged by design)', () => {
      const dir = makeProject();
      try {
        gsd(dir, 'state.update', 'Status', 'Phase 4 shipped — PR #7');
        assert.equal(field(read(dir, 'STATE.md'), /^status: (.*)$/m), '"Phase 4 shipped — PR #7"');
      } finally {
        cleanup(dir);
      }
    });
  });

}

// #5543: with no resolvable active milestone, `phase complete` must not write
// into a shipped (archived) <details> block.
describe('#5543 phase complete confines the unresolved-milestone fallback to the active region', () => {
  const SHIPPED = `<details>
<summary>v1.0 (shipped)</summary>

### Phase 1: Old

**Goal:** old
**Plans:** 1/1
Plans:
- [ ] 01-01-PLAN.md

</details>
`;
  const ACTIVE = `
## v2.0 Active

- [ ] **Phase 1: New**

### Phase 1: New

**Goal:** new
**Plans:** 0/1
Plans:
- [ ] 01-01-PLAN.md
`;
  let dir;
  const seed = (roadmap, state) => {
    fs.mkdirSync(path.join(dir, '.planning', 'phases', '01-new'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), state);
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '01-new', '01-01-PLAN.md'),
      '---\nphase: new\nplan: 01-01\nwave: 1\n---\n# Plan\n');
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '01-new', '01-01-SUMMARY.md'),
      '---\nphase: new\nplan: 01-01\n---\n# Summary\n');
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '01-new', '01-VERIFICATION.md'),
      '---\nstatus: passed\n---\n# Verification\n');
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${roadmap}`);
  };
  const roadmapText = () => fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf8');
  const complete = () => {
    const r = runGsdTools('phase complete 1', dir);
    assert.ok(r.success, `phase complete failed: ${r.error}`);
  };

  beforeEach(() => { dir = createTempProject(); });
  afterEach(() => { cleanup(dir); });

  test('ticks the active phase and leaves the shipped <details> block byte-identical', () => {
    seed(SHIPPED + ACTIVE, '# State\n');
    complete();
    const out = roadmapText();
    assert.ok(out.includes(SHIPPED), `shipped block was modified:\n${out}`);
    const active = out.slice(out.lastIndexOf('</details>'));
    assert.match(active, /- \[x\] 01-01-PLAN\.md/);
    assert.match(active, /- \[x\] \*\*Phase 1: New\*\*/);
  });

  test('with two shipped blocks only the region after the last one is written', () => {
    const second = SHIPPED.replace('v1.0', 'v1.5').replace('Phase 1: Old', 'Phase 1: Older');
    seed(SHIPPED + '\n' + second + ACTIVE, '# State\n');
    complete();
    const out = roadmapText();
    assert.ok(out.includes(SHIPPED) && out.includes(second), `a shipped block was modified:\n${out}`);
    assert.match(out.slice(out.lastIndexOf('</details>')), /- \[x\] 01-01-PLAN\.md/);
  });

  test('a sole-milestone ROADMAP without a milestone key still completes its phase', () => {
    seed(ACTIVE.trimStart(), '# State\n');
    complete();
    const out = roadmapText();
    assert.match(out, /- \[x\] 01-01-PLAN\.md/);
    assert.match(out, /- \[x\] \*\*Phase 1: New\*\*/);
  });

  test('a resolvable milestone in STATE.md still scopes to it', () => {
    seed(SHIPPED + ACTIVE, '---\nmilestone: v2.0\n---\n# State\n');
    complete();
    const out = roadmapText();
    assert.ok(out.includes(SHIPPED), `shipped block was modified:\n${out}`);
    assert.match(out.slice(out.lastIndexOf('</details>')), /- \[x\] 01-01-PLAN\.md/);
  });

  test('an active phase listed BEFORE a trailing shipped block is completed and the block is untouched', () => {
    seed(ACTIVE.trimStart() + '\n' + SHIPPED, '# State\n');
    complete();
    const out = roadmapText();
    assert.ok(out.endsWith(SHIPPED), `shipped block was modified:\n${out}`);
    const active = out.slice(0, out.indexOf('<details>'));
    assert.match(active, /- \[x\] 01-01-PLAN\.md/);
    assert.match(active, /- \[x\] \*\*Phase 1: New\*\*/);
  });

  test('a <details> block inside the resolved milestone window is left untouched (#5483 shared editCurrentMilestone)', () => {
    const inside = ACTIVE.replace('\n### Phase 1: New', `\n${SHIPPED}\n### Phase 1: New`);
    seed(inside, '---\nmilestone: v2.0\n---\n# State\n');
    complete();
    const out = roadmapText();
    const sectionizer = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
    assert.deepStrictEqual(sectionizer.extractTaggedBlocks(out, 'details'), sectionizer.extractTaggedBlocks(inside, 'details'));
    const planRows = (text) => sectionizer.iterateBullets(text).filter((b) => b.text.startsWith('01-01-PLAN.md'));
    assert.deepStrictEqual(planRows(sectionizer.extractTaggedBlocks(out, 'details').join('\n')).map((b) => b.checked), [false]);
    assert.deepStrictEqual(planRows(sectionizer.stripTaggedBlocks(out, 'details')).map((b) => b.checked), [true]);
  });

  test('a </details> inside a code fence before the active phase does not hide the active phase', () => {
    const fenced = '```html\n</details>\n```\n';
    seed(fenced + ACTIVE, '# State\n');
    complete();
    const out = roadmapText();
    assert.ok(out.startsWith(`# Roadmap\n\n${fenced}`), out);
    assert.match(out, /- \[x\] 01-01-PLAN\.md/);
    assert.match(out, /- \[x\] \*\*Phase 1: New\*\*/);
  });

  test('a </details> in prose after the active phase does not hide the active phase', () => {
    seed(ACTIVE.trimStart() + '\nNote: shipped blocks end with `</details>`.\n', '# State\n');
    complete();
    const out = roadmapText();
    assert.match(out, /- \[x\] 01-01-PLAN\.md/);
    assert.match(out, /- \[x\] \*\*Phase 1: New\*\*/);
    assert.ok(out.includes('Note: shipped blocks end with `</details>`.'), out);
  });
});

// #5599: `phase insert` allocated the right decimal number but spliced the new
// section (and checklist bullet) before the target's existing LATER decimal
// children, so ROADMAP.md order contradicted the phase numbers
// (13, 13.2, 13.1, 14). These tests assert ORDER, not just `phase_number`.
describe('phase insert placement (#5599)', () => {
  const section = (num) => `### Phase ${num}: Work ${num}\n**Goal:** g${num}\n**Depends on:** none\n**Plans:** 0 plans\n`;
  const headingRoadmap = (nums) => `# Roadmap\n\n## Milestone v1\n\n${nums.map(section).join('\n')}`;
  const bulletRoadmap = (nums) => `# Roadmap\n\n${nums.map((n) => `- [ ] Phase ${n}: Work ${n}`).join('\n')}\n`;
  const headingOrder = (roadmap) => [...roadmap.matchAll(/^#{2,4}\s+Phase\s+(\S+?):/gm)].map((m) => m[1]);
  const bulletOrder = (roadmap) => [...roadmap.matchAll(/^-\s*\[[ x]\]\s*(?:\*\*)?Phase\s+(\S+?):/gm)].map((m) => m[1]);

  // A fresh project per insert: allocation counts on-disk phase directories,
  // so reusing one project across inserts would change the allocated number.
  function insert(args, roadmapText) {
    const dir = createTempProject();
    try {
      const roadmapPath = path.join(dir, '.planning', 'ROADMAP.md');
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{}');
      fs.writeFileSync(roadmapPath, roadmapText);
      const result = runGsdTools(['phase', 'insert', ...args], dir);
      assert.ok(result.success, `phase insert failed: ${result.error}`);
      return { out: JSON.parse(result.output), roadmap: fs.readFileSync(roadmapPath, 'utf8') };
    } finally {
      cleanup(dir);
    }
  }

  test('heading roadmap: a new child lands after the existing child, before the next phase', () => {
    const { out, roadmap } = insert(['13', 'Gamma'], headingRoadmap(['13', '13.1', '14']));
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '13.2', '14']);
  });

  test('--sibling insert after a mid child lands after the later sibling', () => {
    const { out, roadmap } = insert(['13.1', 'Gamma', '--sibling'], headingRoadmap(['13', '13.1', '13.2', '14']));
    assert.equal(out.phase_number, '13.3');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '13.2', '13.3', '14']);
  });

  test('bullet-only roadmap: a new child bullet lands after the existing child bullet', () => {
    const { out, roadmap } = insert(['13', 'Gamma'], bulletRoadmap(['13', '13.1', '14']));
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(bulletOrder(roadmap), ['13', '13.1', '13.2', '14']);
  });

  test('13.10 sorts after 13.9 (numeric, not lexical)', () => {
    const nums = ['13', '13.1', '13.2', '13.3', '13.4', '13.5', '13.6', '13.7', '13.8', '13.9', '14'];
    const { out, roadmap } = insert(['13', 'Tenth'], headingRoadmap(nums));
    assert.equal(out.phase_number, '13.10');
    assert.deepEqual(headingOrder(roadmap), [...nums.slice(0, -1), '13.10', '14']);
  });

  test('last-child control: inserting under the last child still lands right after it', () => {
    const { out, roadmap } = insert(['13.1', 'Deep'], headingRoadmap(['13', '13.1', '14']));
    assert.equal(out.phase_number, '13.1.1');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '13.1.1', '14']);
  });

  test('no-children control: a first child lands right after its parent', () => {
    const { out, roadmap } = insert(['13', 'First'], headingRoadmap(['13', '14']));
    assert.equal(out.phase_number, '13.1');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '14']);
  });

  test('target is the last phase in the file: the new child is appended after its children', () => {
    const { out, roadmap } = insert(['13', 'Tail'], headingRoadmap(['12', '13', '13.1']));
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(headingOrder(roadmap), ['12', '13', '13.1', '13.2']);
  });

  test('grandchildren stay inside the parent subtree: new child lands after them', () => {
    const { out, roadmap } = insert(['13', 'Next'], headingRoadmap(['13', '13.1', '13.1.1', '14']));
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '13.1.1', '13.2', '14']);
  });

  test('negative space: phase 130 is not a descendant of phase 13', () => {
    const { out, roadmap } = insert(['13', 'Child'], headingRoadmap(['13', '130']));
    assert.equal(out.phase_number, '13.1');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '130']);
  });

  test('bullet-only roadmap: --sibling insert after a mid child lands after the later sibling', () => {
    const { out, roadmap } = insert(['13.1', 'Gamma', '--sibling'], bulletRoadmap(['13', '13.1', '13.2', '14']));
    assert.equal(out.phase_number, '13.3');
    assert.deepEqual(bulletOrder(roadmap), ['13', '13.1', '13.2', '13.3', '14']);
  });

  test('bullet-only roadmap: phase 130 is not a descendant of phase 13', () => {
    const { out, roadmap } = insert(['13', 'Child'], bulletRoadmap(['13', '130']));
    assert.equal(out.phase_number, '13.1');
    assert.deepEqual(bulletOrder(roadmap), ['13', '13.1', '130']);
  });

  test('bullet-only roadmap: the target is the last bullet and its children run to end of file', () => {
    const { out, roadmap } = insert(['13', 'Tail'], bulletRoadmap(['12', '13', '13.1', '13.2']));
    assert.equal(out.phase_number, '13.3');
    assert.deepEqual(bulletOrder(roadmap), ['12', '13', '13.1', '13.2', '13.3']);
  });

  test('bold bullets: a new child lands after the existing bold child bullet', () => {
    const bold = '# Roadmap\n\n- [ ] **Phase 13: A**\n- [ ] **Phase 13.1: B**\n- [ ] **Phase 14: C**\n';
    const { out, roadmap } = insert(['13', 'Gamma'], bold);
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(
      [...roadmap.matchAll(/^-\s*\[[ x]\]\s*\*\*Phase\s+(\S+?):/gm)].map((m) => m[1]),
      ['13', '13.1', '13.2', '14'],
    );
  });

  test('zero-padded headings: target 5 treats 05.1 as its child', () => {
    const { out, roadmap } = insert(['5', 'Gamma'], headingRoadmap(['05', '05.1', '06']));
    assert.equal(out.phase_number, '05.2');
    assert.deepEqual(headingOrder(roadmap), ['05', '05.1', '05.2', '06']);
  });

  test('lettered phase: 3A.1 is a child of 3A', () => {
    const { out, roadmap } = insert(['3A', 'Gamma'], headingRoadmap(['3A', '3A.1', '4']));
    assert.equal(out.phase_number, '03A.2');
    assert.deepEqual(headingOrder(roadmap).map((t) => t.replace(/^0+(?=\d)/, '')), ['3A', '3A.1', '3A.2', '4']);
  });

  test('CRLF roadmap: placement is the same and no line is split', () => {
    const crlf = headingRoadmap(['13', '13.1', '14']).replace(/\n/g, '\r\n');
    const { out, roadmap } = insert(['13', 'Gamma'], crlf);
    assert.equal(out.phase_number, '13.2');
    assert.deepEqual(headingOrder(roadmap), ['13', '13.1', '13.2', '14']);
  });

  test('bracket convention: a new child lands after the bracket-tagged child heading', (t) => {
    const dir = createTempProject();
    t.after(() => cleanup(dir));
    fs.writeFileSync(
      path.join(dir, '.planning', 'config.json'),
      JSON.stringify({ phase_id_convention: 'bracket', project_code: 'GSD' }),
    );
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const roadmapPath = path.join(dir, '.planning', 'ROADMAP.md');
    fs.writeFileSync(
      roadmapPath,
      '# Roadmap\n\n## [GSD.01] v1.0\n\n### [GSD.01] Phase 1: A\n**Goal:** a\n\n### [GSD.01] Phase 1.1: B\n**Goal:** b\n\n### [GSD.01] Phase 2: C\n**Goal:** c\n',
    );
    const result = runGsdTools(['phase', 'insert', '1', 'Gamma'], dir);
    assert.ok(result.success, `phase insert failed: ${result.error}`);
    const order = [...fs.readFileSync(roadmapPath, 'utf8').matchAll(/^#{2,4}\s+\[GSD\.01\]\s+(?:Phase\s+)?(\S+?):/gm)].map((m) => m[1]);
    assert.deepEqual(order, ['1', '1.1', '01.02', '2']);
  });

  // Placement property: for any number of existing children, either allocation
  // mode, zero padding on/off and either roadmap style, the inserted entry is the
  // last member of its family and the following top-level phase stays last.
  test('property: the new entry is always the last of its family and the next phase stays last', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 6 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (children, sibling, padded, bullets) => {
          const sibling_ = sibling && children >= 1;
          const pad = (n) => (padded ? String(n).padStart(2, '0') : String(n));
          const kids = Array.from({ length: children }, (_, i) => `${pad(5)}.${i + 1}`);
          const nums = [pad(5), ...kids, pad(6)];
          const text = bullets ? bulletRoadmap(nums) : headingRoadmap(nums);
          const args = sibling_ ? [kids[0], 'P', '--sibling'] : [pad(5), 'P'];
          const { out, roadmap } = insert(args, text);
          // Zero padding is not significant: compare canonical tokens.
          const canon = (list) => list.map((t) => t.replace(/(^|\.)0+(?=\d)/g, '$1'));
          const order = (bullets ? bulletOrder : headingOrder)(roadmap);
          assert.deepEqual(canon(order), canon([pad(5), ...kids, out.phase_number, pad(6)]));
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe('#5679: phase insert names another milestone', () => {
  const STATE_V11 = ['---', 'milestone: v1.1', '---', '', '# State', ''].join('\n');

  const ROADMAP_TITLE_AND_V10_HEADING = [
    '# Roadmap',
    '',
    '### ✅ v1.0: First release (Shipped)',
    '',
  ];
  const ROADMAP_V11 = [
    '### 🚧 v1.1: Second release (In Progress)',
    '',
    '- [ ] Phase 3: Export',
    '- [ ] Phase 4: Reports',
    '',
    '#### Phase 3: Export',
    '**Goal:** export',
    '',
    '#### Phase 4: Reports',
    '**Goal:** reports',
    '',
  ];
  const ROADMAP = [
    ...ROADMAP_TITLE_AND_V10_HEADING,
    '- [x] Phase 1: Setup',
    '- [x] Phase 2: Core',
    '',
    '#### Phase 1: Setup',
    '**Goal:** setup',
    '',
    '#### Phase 2: Core',
    '**Goal:** core',
    '',
    ...ROADMAP_V11,
  ].join('\n');
  // Phase 2 is a checklist bullet in v1.0 with no `#### Phase 2` detail heading.
  const ROADMAP_NO_DETAIL = [
    ...ROADMAP_TITLE_AND_V10_HEADING,
    '- [x] Phase 1: Setup',
    '- [x] Phase 2: Core',
    '',
    '#### Phase 1: Setup',
    '**Goal:** setup',
    '',
    ...ROADMAP_V11,
  ].join('\n');

  function listPhaseDirs(dir) {
    const phasesDir = path.join(dir, '.planning', 'phases');
    return fs.existsSync(phasesDir) ? fs.readdirSync(phasesDir).sort() : [];
  }

  // Runs `phase insert` in a fresh project; always cleans up.
  function runInsert(args, roadmapText, { state = STATE_V11, config = '{}' } = {}) {
    const dir = createTempProject();
    try {
      const roadmapPath = path.join(dir, '.planning', 'ROADMAP.md');
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), config);
      fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), state);
      fs.writeFileSync(roadmapPath, roadmapText);
      const roadmapBefore = fs.readFileSync(roadmapPath, 'utf8');
      const dirsBefore = listPhaseDirs(dir);
      const result = runGsdTools(['phase', 'insert', ...args], dir);
      return {
        result,
        roadmapBefore,
        roadmapAfter: fs.readFileSync(roadmapPath, 'utf8'),
        dirsBefore,
        dirsAfter: listPhaseDirs(dir),
      };
    } finally {
      cleanup(dir);
    }
  }

  test('phase in a closed milestone: the error names that milestone and the current one', () => {
    const { result } = runInsert(['2', 'Hotfix for v1.0'], ROADMAP);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('milestone v1.0'), `error was: ${result.error}`);
    assert.ok(result.error.includes('current milestone is v1.1'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('not found in ROADMAP.md'), `error was: ${result.error}`);
  });

  test('phase in a closed milestone: nothing is written', () => {
    const { result, roadmapBefore, roadmapAfter, dirsBefore, dirsAfter } = runInsert(
      ['2', 'Hotfix for v1.0'],
      ROADMAP,
    );
    assert.equal(result.success, false);
    assert.equal(roadmapAfter, roadmapBefore);
    assert.deepEqual(dirsAfter, dirsBefore);
  });

  test('phase absent from the whole file keeps the not-found message', () => {
    const { result } = runInsert(['9', 'x'], ROADMAP);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Phase 9 not found in ROADMAP.md'), `error was: ${result.error}`);
  });

  test('phase only in another milestone checklist: gets the other-milestone message', () => {
    const { result } = runInsert(['2', 'x'], ROADMAP_NO_DETAIL);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('milestone v1.0'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('missing a detail section'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('not found in ROADMAP.md'), `error was: ${result.error}`);
  });

  test('milestone boundary: phases 1 and 2 of v1.0 are rejected, first phase of v1.1 inserts', () => {
    for (const phase of ['1', '2']) {
      const closed = runInsert([phase, 'x'], ROADMAP);
      assert.equal(closed.result.success, false, `phase ${phase} must be rejected`);
      assert.ok(closed.result.error.includes('milestone v1.0'), `error was: ${closed.result.error}`);
    }
    const first = runInsert(['3', 'x'], ROADMAP);
    assert.ok(first.result.success, `phase insert failed: ${first.result.error}`);
    assert.equal(JSON.parse(first.result.output).phase_number, '03.1');
  });

  const V11_SECTION = [
    '### 🚧 v1.1 Next (In Progress)',
    '',
    '#### Phase 3: Export',
    '**Goal**: e',
    '',
  ];
  const V10_ARCHIVE = [
    '<details>',
    '<summary>✅ v1.0 MVP (Phases 1-2) - SHIPPED 2026-01-01</summary>',
    '',
    '### Phase 1: Setup',
    '**Goal**: s',
    '',
    '### Phase 2: Core',
    '**Goal**: c',
    '',
    '</details>',
    '',
  ];

  test('canonical <details> archive layout: the error names the archived milestone', () => {
    const roadmap = ['# Roadmap', '', ...V10_ARCHIVE, ...V11_SECTION].join('\n');
    const { result } = runInsert(['2', 'x'], roadmap);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('milestone v1.0'), `error was: ${result.error}`);
    assert.ok(result.error.includes('current milestone is v1.1'), `error was: ${result.error}`);
  });

  test('<details> archive after the current milestone section: names v1.0, never the current milestone as owner', () => {
    const roadmap = ['# Roadmap', '', ...V11_SECTION, '## Archive', '', ...V10_ARCHIVE].join('\n');
    const { result } = runInsert(['2', 'x'], roadmap);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('milestone v1.0'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('milestone v1.1, but'), `error was: ${result.error}`);
  });

  test('STATE.md without a milestone: the derived current milestone is not attributed to STATE.md', () => {
    const roadmap = ['# Roadmap', '', ...V10_ARCHIVE, '## 🚧 v1.1 Next (In Progress)', '', '### Phase 3: Export', '**Goal**: e', ''].join('\n');
    const { result } = runInsert(['2', 'x'], roadmap, { state: '# State\n' });
    assert.equal(result.success, false);
    assert.ok(!result.error.includes("STATE.md's current milestone"), `error was: ${result.error}`);
    assert.ok(result.error.includes('current milestone is v1.1'), `error was: ${result.error}`);
  });

  describe('bracket convention', () => {
    const BRACKET_CONFIG = JSON.stringify({ project_code: 'CK', phase_id_convention: 'bracket' });
    const BRACKET_STATE = ['---', 'milestone: v2.0', '---', '', '# State', ''].join('\n');
    const BRACKET_ROADMAP = [
      '# Roadmap',
      '',
      '## [CK.02] v2.0 — Current',
      '',
      '### [CK.02] 01: One',
      '**Goal:** keep',
      '',
      '<details>',
      '<summary>✅ v1.9 Archive - SHIPPED</summary>',
      '',
      '### [CK.02] 02: Archived',
      '**Goal:** old',
      '',
      '</details>',
      '',
    ].join('\n');
    const bracketInsert = (phase) =>
      runInsert([phase, 'x'], BRACKET_ROADMAP, { state: BRACKET_STATE, config: BRACKET_CONFIG });

    test('phase absent from the whole file keeps the could-not-find-live text', () => {
      const { result } = bracketInsert('9');
      assert.equal(result.success, false);
      assert.ok(
        result.error.includes('Could not find live [CK.02] 09 heading in the active milestone window (primary range)'),
        `error was: ${result.error}`,
      );
    });
  });

  test('phase mentioned only inside a fenced block and an HTML comment: not found, never attributed to a milestone', () => {
    const roadmap = [
      '# Roadmap',
      '',
      '### 🚧 v1.1 Next (In Progress)',
      '',
      '#### Phase 3: Export',
      '**Goal**: e',
      '',
      '```',
      '- [ ] **Phase 9: Example**',
      '### Phase 9: Example',
      '```',
      '',
      '<!--',
      '- [ ] **Phase 9: Commented**',
      '-->',
      '',
    ].join('\n');
    const { result } = runInsert(['9', 'x'], roadmap);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Phase 9 not found in ROADMAP.md'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('milestone'), `error was: ${result.error}`);
  });
  test('bullet-only roadmap whose only phase bullet is fenced: not found, bytes unchanged', () => {
    const roadmap = [
      '# Roadmap',
      '',
      '- [ ] **Phase 3: Export**',
      '',
      '```',
      '- [ ] **Phase 9: Example**',
      '```',
      '',
    ].join('\n');
    const { result, roadmapBefore, roadmapAfter } = runInsert(['9', 'x'], roadmap);
    assert.equal(result.success, false);
    assert.ok(result.error.includes('Phase 9 not found in ROADMAP.md'), `error was: ${result.error}`);
    assert.ok(!result.error.includes('milestone'), `error was: ${result.error}`);
    assert.equal(roadmapAfter, roadmapBefore);
  });

  test('bullet-only roadmap with a fenced example bullet before the real one: inserts after the real bullet in its bold style', () => {
    const fence = ['```', '- [ ] Phase 2: Example', '```'].join('\n');
    const real = '- [ ] **Phase 2: Real**';
    const roadmap = ['# Roadmap', '', fence, '', real, '- [ ] **Phase 3: Next**', ''].join('\n');
    const { result, roadmapAfter } = runInsert(['2', 'x'], roadmap);
    assert.ok(result.success, `phase insert failed: ${result.error}`);
    assert.ok(roadmapAfter.includes(fence), 'fence content must be byte-identical');
    assert.equal(
      roadmapAfter,
      roadmap.replace(real, `${real}\n- [ ] **Phase 02.1: x**`),
    );
  });
});

describe('#5676: phase.complete under milestone-prefixed', () => {
  // firstTime=false: 3-01 already complete, STATE on 3-02 (re-completion).
  // firstTime=true: 3-01 unchecked/in progress, STATE on 3-01.
  const buildFixture = (firstTime) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5676-'));
    const put = (rel, lines) => {
      const file = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines.join('\n'));
    };
    put('.planning/config.json', [JSON.stringify({ phase_id_convention: 'milestone-prefixed' })]);
    put('.planning/ROADMAP.md', [
      '---',
      'phase_id_convention: milestone-prefixed',
      '---',
      '',
      '# Roadmap',
      '',
      '## [GSD] v1.0 — Core',
      '',
      firstTime ? '- [ ] **Phase 3-01: Alpha**' : '- [x] **Phase 3-01: Alpha**',
      '- [ ] **Phase 3-02: Beta**',
      '',
      '### Phase 3-01: Alpha',
      '**Goal:** A',
      '**Plans**: 1 plans',
      '',
      '### Phase 3-02: Beta',
      '**Goal:** B',
      '**Plans**: 1 plans',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      firstTime ? '| 3-01. Alpha | 0/1 | In progress | - |' : '| 3-01. Alpha | 1/1 | Complete | 2026-10-01 |',
      '| 3-02. Beta | 0/1 | In progress | - |',
      '',
    ]);
    put('.planning/phases/03-01-alpha/03-01-01-PLAN.md', ['# Plan', '']);
    put('.planning/phases/03-01-alpha/03-01-01-SUMMARY.md', ['# Summary', '']);
    put('.planning/phases/03-01-alpha/03-01-VERIFICATION.md', ['---', 'status: passed', '---', '', '# Verification', '']);
    put('.planning/phases/03-02-beta/03-02-01-PLAN.md', ['# Plan', '']);
    put('.planning/STATE.md', [
      '---',
      'milestone: v1.0',
      firstTime ? 'current_phase: 3-01' : 'current_phase: 3-02',
      'status: executing',
      '---',
      '',
      '# State',
      '',
      '## Current Position',
      '',
      firstTime ? 'Phase: 3-01 of 2 (Alpha)' : 'Phase: 3-02 of 2 (Beta)',
      'Plan: 1 of 1 in current phase',
      'Status: In progress',
      '',
    ]);
    gitOrThrow(['init', '-q'], { cwd: tmp });
    gitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: tmp });
    gitOrThrow(['config', 'user.name', 'Test'], { cwd: tmp });
    gitOrThrow(['add', '-A'], { cwd: tmp });
    gitOrThrow(['commit', '-qm', 'init'], { cwd: tmp });
    return tmp;
  };

  test('#5676: first-time completion of 3-01 advances STATE to 3-02', () => {
    const tmp = buildFixture(true);
    try {
      const result = runGsdTools(['query', 'phase.complete', '3-01'], tmp, isolatedEnv({ home: tmp }));
      assert.ok(result.success, `phase.complete should succeed: ${result.error}`);

      const state = fs.readFileSync(path.join(tmp, '.planning', 'STATE.md'), 'utf8');
      assert.match(state, /^current_phase: "?0?3-02"?$/m);
      assert.match(state, /^current_phase_name: "?Beta"?$/m);
      assert.match(state, /^Phase: .*3-02/m);
      assert.doesNotMatch(state, /02: beta/i);
    } finally {
      cleanup(tmp);
    }
  });

  test('#5676: re-completing 3-01 does not rewind STATE from 3-02', () => {
    const tmp = buildFixture(false);
    try {
      const result = runGsdTools(['query', 'phase.complete', '3-01'], tmp, isolatedEnv({ home: tmp }));
      assert.ok(result.success, `phase.complete should succeed: ${result.error}`);

      const state = fs.readFileSync(path.join(tmp, '.planning', 'STATE.md'), 'utf8');
      assert.match(state, /^current_phase: "?3-02"?$/m);
      assert.match(state, /^Phase: .*3-02/m);
    } finally {
      cleanup(tmp);
    }
  });
});

describe('#5676: find-phase directory token under milestone-prefixed', () => {
  const buildFindFixture = (convention, dir, prefix) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5676-find-'));
    const put = (rel, lines) => {
      const file = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines.join('\n'));
    };
    put('.planning/config.json', [JSON.stringify(convention === 'legacy' ? {} : { phase_id_convention: convention })]);
    put('.planning/ROADMAP.md', [
      '---',
      `phase_id_convention: ${convention}`,
      '---',
      '',
      '# Roadmap',
      '',
      '## [GSD] v1.0 — Core',
      '',
      `### Phase ${prefix}: Beta`,
      '**Goal:** B',
      '**Plans**: 1 plans',
      '',
    ]);
    put(`.planning/phases/${dir}/${prefix}-01-PLAN.md`, ['# Plan', '']);
    put('.planning/STATE.md', ['---', 'milestone: v1.0', 'status: executing', '---', '', '# State', '']);
    return tmp;
  };

  test('#5676: find-phase 3-02 reports phase 03-02 with slug beta', () => {
    const tmp = buildFindFixture('milestone-prefixed', '03-02-beta', '03-02');
    try {
      const result = runGsdTools(['find-phase', '3-02'], tmp);
      assert.ok(result.success, `find-phase should succeed: ${result.error}`);
      const found = JSON.parse(result.output);
      assert.strictEqual(found.directory, '.planning/phases/03-02-beta');
      assert.strictEqual(found.phase_number, '03-02');
      assert.strictEqual(found.phase_name, 'beta');
    } finally {
      cleanup(tmp);
    }
  });

  test('#5676: find-phase keeps the legacy NN-slug split on an integer phase', () => {
    const tmp = buildFindFixture('legacy', '02-beta', '02');
    try {
      const result = runGsdTools(['find-phase', '2'], tmp);
      assert.ok(result.success, `find-phase should succeed: ${result.error}`);
      const found = JSON.parse(result.output);
      assert.strictEqual(found.phase_number, '02');
      assert.strictEqual(found.phase_name, 'beta');
    } finally {
      cleanup(tmp);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #5844: the ghost REQ-ID check must read registration the way the project
// wrote it: any checkbox mark (`[~]`, `[-]`, …) and a Traceability table that
// has no Status column both count as "registered".
// ─────────────────────────────────────────────────────────────────────────────
describe('issue #5844: ghost REQ-ID check accepts any checkbox mark and Status-less Traceability tables', () => {
  const STATUS_TABLE = ['| Requirement | Phase | Status |', '|-------------|-------|--------|', '| KNOWN-01 | Phase 01 | Pending |'];
  const NO_STATUS_TABLE = ['| Requirement | Phase |', '|-------------|-------|', '| KNOWN-01 | Phase 01 |'];

  function build5844Fixture({ reqBody, tableLines, roadmapRequirementsLine = '[KNOWN-01]', eol = '\n' }) {
    const tmpDir = build2334GhostSurfaceFixture({ reqBody: [], roadmapRequirementsLine });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      ['# Requirements', '', ...reqBody, '', '## Traceability', '', ...tableLines, ''].join(eol),
    );
    return tmpDir;
  }
  function completePhase1(tmpDir) {
    const { output } = runVerifiedPhaseComplete(['phase', 'complete', '1'], tmpDir);
    return JSON.parse(output).warnings || [];
  }
  const ghostWarningFor = (warnings, id) => warnings.some((w) => /not registered anywhere/i.test(w) && w.includes(id));

  test('#5844-1: a [~] body line with a Status-less Traceability table gives no ghost warning', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [~] **KNOWN-01**: partially done'], tableLines: NO_STATUS_TABLE });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(!ghostWarningFor(warnings, 'KNOWN-01'), `KNOWN-01 is registered (line + row), got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-1b: a [~] body line with a Status table gives no ghost warning', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [~] **KNOWN-01**: partially done'], tableLines: ['| Requirement | Phase | Status |', '|---|---|---|'] });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(!ghostWarningFor(warnings, 'KNOWN-01'), `[~] body line registers the ID, got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-2: an ID with neither a body line nor a row still warns', () => {
    const tmpDir = build5844Fixture({
      reqBody: ['## Active', '', '- [~] **OTHER-01**: something else'],
      tableLines: NO_STATUS_TABLE.map((l) => l.replace('KNOWN-01', 'OTHER-01')),
    });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(ghostWarningFor(warnings, 'KNOWN-01'), `KNOWN-01 is registered nowhere, got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-3: the TBD placeholder is exempt from the ghost warning', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [ ] **KNOWN-01**: a thing'], tableLines: NO_STATUS_TABLE, roadmapRequirementsLine: 'TBD' });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(!warnings.some((w) => /\bTBD\b/.test(w)), `TBD must not be warned about, got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-4: a row found in a table with no Status column is reported as a missing Status column, not a missing row', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [ ] **KNOWN-01**: a thing'], tableLines: NO_STATUS_TABLE });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(
        warnings.some((w) => /Traceability row write skipped/.test(w) && /row found but the table has no Status column to write/.test(w) && w.includes('KNOWN-01')),
        `expected the no-Status-column message, got: ${JSON.stringify(warnings)}`,
      );
      assert.ok(!warnings.some((w) => /no matching row found/.test(w)), `the row exists; got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-5: a Status table is unchanged: the row flips to Complete and nothing warns', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [ ] **KNOWN-01**: a thing'], tableLines: STATUS_TABLE });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(!warnings.some((w) => w.includes('KNOWN-01')), `no KNOWN-01 warning expected, got: ${JSON.stringify(warnings)}`);
      const after = fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
      assert.match(after, /\| KNOWN-01 \| Phase 01 \| Complete \|/);
      assert.match(after, /- \[x\] \*\*KNOWN-01\*\*/);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('#5844-6: CRLF REQUIREMENTS.md with a [~] line and a Status-less table gives no ghost warning', () => {
    const tmpDir = build5844Fixture({ reqBody: ['## Active', '', '- [~] **KNOWN-01**: partially done'], tableLines: NO_STATUS_TABLE, eol: '\r\n' });
    try {
      const warnings = completePhase1(tmpDir);
      assert.ok(!ghostWarningFor(warnings, 'KNOWN-01'), `CRLF must not change the answer, got: ${JSON.stringify(warnings)}`);
    } finally {
      cleanup(tmpDir);
    }
  });
});


/**
 * #5726 — `phase add`, `phase add-batch` and `phase insert` must not widen the
 * milestone window to the whole unshipped roadmap when STATE.md names a
 * milestone that has no heading in ROADMAP.md.
 *
 * Behavioral CLI tests: each case builds a fixture project, runs the real
 * gsd-tools CLI, and asserts on exit status, stderr and the bytes left on disk.
 */
const TWO_MILESTONES = [
  '# Roadmap',
  '',
  '## v2.0 Alpha',
  '',
  '### Phase 1: One',
  '**Goal:** a',
  '',
  '### Phase 2: Two',
  '**Goal:** b',
  '**Depends on:** Phase 1',
  '',
  '## v3.0 Beta',
  '',
  '### Phase 3: Three',
  '**Goal:** c',
  '',
].join('\n');

const FREE_FORM = [
  '# Roadmap',
  '',
  '### Phase 1: Alpha',
  '**Goal:** a',
  '',
  '### Phase 2: Beta',
  '**Goal:** b',
  '',
].join('\n');

describe('#5726 phase write verbs on an unresolved STATE milestone', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), '{}');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function setup({ roadmap, milestone }) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const state = milestone === undefined
      ? '# State\n'
      : `---\nmilestone: ${milestone}\n---\n\n# State\n`;
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), state);
  }

  const roadmapBytes = () => fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'));
  const phaseDirs = () => {
    const dir = path.join(tmpDir, '.planning', 'phases');
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };

  const VERBS = [
    ['phase add', (cwd) => runGsdTools(['phase', 'add', 'New thing'], cwd)],
    ['phase add-batch', (cwd) => runGsdTools(['phase', 'add-batch', '--descriptions', '["New one","New two"]'], cwd)],
    ['phase insert', (cwd) => runGsdTools(['phase', 'insert', '3', 'Urgent fix'], cwd)],
  ];

  for (const stateMilestone of ['v9.9', 'v3.1']) {
    for (const [verb, run] of VERBS) {
      test(`${verb} refuses STATE milestone ${stateMilestone} with no heading, names it, writes nothing`, () => {
        setup({ roadmap: TWO_MILESTONES, milestone: stateMilestone });
        const beforeRoadmap = roadmapBytes();
        const beforeDirs = phaseDirs();

        const result = run(tmpDir);

        assert.equal(result.success, false, `${verb} must refuse: ${result.output}`);
        assert.notEqual(result.exitCode, 0);
        assert.ok(result.error.includes(stateMilestone), `error must name ${stateMilestone}: ${result.error}`);
        assert.ok(result.error.includes(verb), `error must name the verb ${verb}: ${result.error}`);
        assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
        assert.deepEqual(phaseDirs(), beforeDirs, 'no phase directory may be created');
      });
    }
  }

  test('phase add with STATE naming a real heading (v3.0) allocates 4 and depends on 3', () => {
    setup({ roadmap: TWO_MILESTONES, milestone: 'v3.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 4);
    const roadmap = roadmapBytes().toString('utf-8');
    assert.match(roadmap, /### Phase 4: New thing[\s\S]*\*\*Depends on:\*\* Phase 3/);
    assert.deepEqual(phaseDirs(), ['04-new-thing']);
  });

  test('phase add-batch with STATE naming a real heading (v3.0) allocates 4 and 5', () => {
    setup({ roadmap: TWO_MILESTONES, milestone: 'v3.0' });
    const result = runGsdTools(['phase', 'add-batch', '--descriptions', '["New one","New two"]'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.deepEqual(JSON.parse(result.output).phases.map((p) => p.phase_number), [4, 5]);
  });

  test('phase insert with STATE naming a real heading (v3.0) inserts 3.1', () => {
    setup({ roadmap: TWO_MILESTONES, milestone: 'v3.0' });
    const result = runGsdTools(['phase', 'insert', '3', 'Urgent fix'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, '03.1');
  });

  test('STATE milestone v3 (prefix of the v3.0 heading) resolves to that heading: unchanged', () => {
    setup({ roadmap: TWO_MILESTONES, milestone: 'v3' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 4);
  });

  for (const [label, milestone] of [
    ['no milestone field', undefined],
    ['an explicit null milestone', 'null'],
  ]) {
    test(`versioned roadmap with ${label}: phase add is unchanged`, () => {
      setup({ roadmap: TWO_MILESTONES, milestone });
      const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
      assert.equal(result.success, true, result.error);
      assert.equal(JSON.parse(result.output).phase_number, 4);
    });
  }

  test('free-form legacy roadmap with no milestone field: phase add is unchanged', () => {
    setup({ roadmap: FREE_FORM, milestone: undefined });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 3);
  });

  test('free-form legacy roadmap with STATE milestone v1.0 (no milestone headings anywhere): phase add is unchanged', () => {
    setup({ roadmap: FREE_FORM, milestone: 'v1.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 3);
  });

  test('free-form legacy roadmap with STATE milestone v1.0: phase add-batch and insert are unchanged', () => {
    setup({ roadmap: FREE_FORM, milestone: 'v1.0' });
    const batch = runGsdTools(['phase', 'add-batch', '--descriptions', '["New one"]'], tmpDir);
    assert.equal(batch.success, true, batch.error);
    const insert = runGsdTools(['phase', 'insert', '2', 'Urgent fix'], tmpDir);
    assert.equal(insert.success, true, insert.error);
  });

  // A version token in a Phase heading, a fence or an HTML comment is not a
  // milestone heading, so it must not make a free-form roadmap "versioned".
  const PHASE_HEADING_VERSION = [
    '# Roadmap',
    '',
    '### Phase 1: Migrate to v2.0 API',
    '**Goal:** a',
    '',
    '### Phase 2: Two',
    '**Goal:** b',
    '',
  ].join('\n');

  const FENCED_AND_COMMENTED_VERSION = [
    '# Roadmap',
    '',
    '### Phase 1: One',
    '**Goal:** a',
    '',
    '```',
    '## v3.0 Example',
    '```',
    '',
    '<!--',
    '## v4.0 Hidden',
    '-->',
    '',
  ].join('\n');

  test('Phase heading naming a version, STATE milestone v1.0: phase add is unchanged', () => {
    setup({ roadmap: PHASE_HEADING_VERSION, milestone: 'v1.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 3);
  });

  test('Phase heading naming a version, STATE milestone v1.0: phase add-batch and insert are unchanged', () => {
    setup({ roadmap: PHASE_HEADING_VERSION, milestone: 'v1.0' });
    const batch = runGsdTools(['phase', 'add-batch', '--descriptions', '["New one"]'], tmpDir);
    assert.equal(batch.success, true, batch.error);
    const insert = runGsdTools(['phase', 'insert', '2', 'Urgent fix'], tmpDir);
    assert.equal(insert.success, true, insert.error);
  });

  test('versioned headings only inside a fence and an HTML comment, STATE milestone v1.0: phase add is unchanged', () => {
    setup({ roadmap: FENCED_AND_COMMENTED_VERSION, milestone: 'v1.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 2);
  });

  // A versioned heading counts only when it is visible: a closed or UNCLOSED
  // HTML comment hides it (an unclosed `<!--` hides everything to EOF), while a
  // heading after a closed comment is still a real milestone heading.
  const roadmapWithTail = (...tail) => ['# Roadmap', '', '### Phase 1: One', '**Goal:** a', '', ...tail].join('\n');
  const HEADING_AFTER_UNCLOSED_COMMENT = roadmapWithTail('<!--', '## v2.0 Next', '');
  const HEADING_AFTER_FENCED_UNCLOSED_COMMENT = roadmapWithTail('```', '<!--', '```', '## v2.0 Next', '');
  const HEADING_AFTER_MID_LINE_UNCLOSED_COMMENT = roadmapWithTail('prose with a stray <!-- opener', '## v2.0 Next', '');
  const HEADING_IN_FENCE_AFTER_TILDE_LINE = roadmapWithTail('```', '~~~', '## v2.0 Next', '```', '');
  const HEADING_INSIDE_CLOSED_COMMENT = roadmapWithTail('<!--', '## v2.0 Next', '-->', '');
  const HEADING_AFTER_CLOSED_COMMENT = roadmapWithTail('<!-- note -->', '## v2.0 Next', '');
  const HEADING_AFTER_REFORMING_COMMENT = roadmapWithTail('<!-<!-- c -->-', '## v2.0 Next', ' -->', '');
  // A fence line inside a CLOSED comment is part of the comment; the comment
  // starts first, so the `-->` after it closes it and the heading is visible.
  const HEADING_AFTER_COMMENT_HOLDING_FENCE = roadmapWithTail('<!-- example:', '```', '-->', '## v2.0 Next', '');
  // `<!-->` and `<!--->` are complete comments (CommonMark 0.31).
  const HEADING_AFTER_EMPTY_COMMENT = roadmapWithTail('<!-->', '## v2.0 Next', '');
  const HEADING_AFTER_DASHED_EMPTY_COMMENT = roadmapWithTail('<!--->', '## v2.0 Next', '');
  // A line-opening unclosed `<!--` (0-3 spaces of indent) hides to EOF; 4 spaces is code, not a comment.
  const HEADING_ON_UNCLOSED_COMMENT_LINE = roadmapWithTail('<!-- ## v2.0 Next', '');
  const HEADING_AFTER_UNCLOSED_COMMENT_INDENT_2 = roadmapWithTail('  <!--', '## v2.0 Next', '');
  const HEADING_AFTER_UNCLOSED_COMMENT_INDENT_3 = roadmapWithTail('   <!--', '## v2.0 Next', '');
  const HEADING_AFTER_UNCLOSED_COMMENT_INDENT_4 = roadmapWithTail('    <!--', '## v2.0 Next', '');

  for (const [shape, roadmap] of [
    ['a versioned heading after an unclosed HTML comment', HEADING_AFTER_UNCLOSED_COMMENT],
    ['a versioned heading on the line of an unclosed HTML comment opener', HEADING_ON_UNCLOSED_COMMENT_LINE],
    ['a versioned heading after an unclosed HTML comment indented 2 spaces', HEADING_AFTER_UNCLOSED_COMMENT_INDENT_2],
    ['a versioned heading after an unclosed HTML comment indented 3 spaces', HEADING_AFTER_UNCLOSED_COMMENT_INDENT_3],
    ['a versioned heading inside a closed HTML comment', HEADING_INSIDE_CLOSED_COMMENT],
    ['a versioned heading inside a ``` fence that holds a ~~~ line', HEADING_IN_FENCE_AFTER_TILDE_LINE],
  ]) {
    test(`${shape}, STATE milestone v1.0: behaves as a roadmap with no recognized milestone heading`, () => {
      setup({ roadmap, milestone: 'v1.0' });
      const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
      assert.equal(result.success, true, result.error);
      assert.equal(JSON.parse(result.output).phase_number, 2);
      const written = roadmapBytes().toString('utf-8').split('\n');
      assert.equal(written.filter((line) => /^### Phase 2: New thing$/.test(line)).length, 1, 'ROADMAP.md must carry the written phase heading');
    });
  }

  for (const [shape, roadmap] of [
    ['a versioned heading after a closed HTML comment', HEADING_AFTER_CLOSED_COMMENT],
    ['a versioned heading after a closed comment that holds a ``` line', HEADING_AFTER_COMMENT_HOLDING_FENCE],
    ['a versioned heading after a `<!-->` comment', HEADING_AFTER_EMPTY_COMMENT],
    ['a versioned heading after a `<!--->` comment', HEADING_AFTER_DASHED_EMPTY_COMMENT],
    ['a versioned heading after a 4-space-indented `<!--` (code, not a comment)', HEADING_AFTER_UNCLOSED_COMMENT_INDENT_4],
    // Pins existing blanking behaviour: `<!-- c -->` is blanked in one pass, so
    // `<!-<!-- c -->-` never re-forms an opener and the heading below it stays visible.
    ['a versioned heading after a re-forming `<!-<!-- c -->-` sequence', HEADING_AFTER_REFORMING_COMMENT],
    ['a versioned heading after a ``` fence that holds an unclosed <!--', HEADING_AFTER_FENCED_UNCLOSED_COMMENT],
    ['a versioned heading after a prose line with a mid-line unclosed <!--', HEADING_AFTER_MID_LINE_UNCLOSED_COMMENT],
  ]) {
    test(`${shape}, STATE milestone v1.0: the heading is recognized, so the unresolved milestone refuses`, () => {
      setup({ roadmap, milestone: 'v1.0' });
      const beforeRoadmap = roadmapBytes();
      const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
      assert.equal(result.success, false, result.output);
      assert.ok(/no milestone heading/.test(result.error), result.error);
      assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
    });
  }

  // STATE names a milestone the ROADMAP marks shipped: the window is the closed
  // milestone, so allocation would collide with its phases.
  const SHIPPED_IN_DETAILS = [
    '# Roadmap',
    '',
    '## v2.0 Current',
    '',
    '### Phase 4: Four',
    '**Goal:** d',
    '',
    '<details>',
    '<summary>✅ v1.0 Shipped (Phases 1-3)</summary>',
    '',
    '### Phase 1: One',
    '**Goal:** a',
    '',
    '### Phase 3: Three',
    '**Goal:** c',
    '',
    '</details>',
    '',
  ].join('\n');

  const SHIPPED_HEADING = [
    '# Roadmap',
    '',
    '## ✅ v1.0 Done (shipped)',
    '',
    '### Phase 1: One',
    '**Goal:** a',
    '',
    '## v2.0 Cur',
    '',
    '### Phase 2: Two',
    '**Goal:** b',
    '',
  ].join('\n');

  for (const [shape, roadmap] of [['a <details> block', SHIPPED_IN_DETAILS], ['a ✅ heading', SHIPPED_HEADING]]) {
    for (const [verb, run] of VERBS) {
      test(`${verb} refuses a STATE milestone v1.0 shipped as ${shape}, names it, writes nothing`, () => {
        setup({ roadmap, milestone: 'v1.0' });
        const beforeRoadmap = roadmapBytes();
        const beforeDirs = phaseDirs();

        const result = run(tmpDir);

        assert.equal(result.success, false, `${verb} must refuse: ${result.output}`);
        assert.ok(result.error.includes('v1.0'), `error must name v1.0: ${result.error}`);
        assert.ok(/already shipped/.test(result.error), `error must say the milestone is already shipped: ${result.error}`);
        assert.ok(result.error.includes(verb), `error must name the verb ${verb}: ${result.error}`);
        assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
        assert.deepEqual(phaseDirs(), beforeDirs, 'no phase directory may be created');
      });
    }
  }

  // One owner predicate: every spelling of "closed" that the window selection
  // treats as closed is also refused as a shipped STATE milestone.
  const closedShapes = [
    ['a trailing title-case Shipped', '## v1.0 MVP Shipped'],
    ['a lowercase status after a dash with a date', '## v1.0 MVP - shipped 2026-01-01'],
    ['a lowercase status in a parenthetical beside another version', '## v1.0 MVP (shipped, replaces v0.9)'],
    ['a leading check mark', '## ✅ v1.0'],
    ['a trailing check mark and capitals', '## v1.0 Core ✅ SHIPPED'],
  ];
  for (const [shape, heading] of closedShapes) {
    for (const [verb, run] of VERBS) {
      test(`${verb} refuses a STATE milestone v1.0 whose heading is ${shape}`, () => {
        const roadmap = `# Roadmap\n\n${heading}\n\n### Phase 1: One\n**Goal:** a\n\n## v2.0 Cur\n\n### Phase 2: Two\n**Goal:** b\n\n`;
        setup({ roadmap, milestone: 'v1.0' });
        const beforeRoadmap = roadmapBytes();

        const result = run(tmpDir);

        assert.equal(result.success, false, `${verb} must refuse: ${result.output}`);
        assert.ok(/already shipped/.test(result.error), `must say already shipped: ${result.error}`);
        assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
      });
    }
  }

  for (const summary of ['v1.0 MVP - shipped 2026-01-01', '✅ v1.0 MVP', 'v1.0 MVP Shipped']) {
    test(`phase add refuses a STATE milestone v1.0 whose <details> summary is "${summary}"`, () => {
      const roadmap = `# Roadmap\n\n## v2.0 Current\n\n### Phase 4: Four\n**Goal:** d\n\n<details>\n<summary>${summary}</summary>\n\n### Phase 1: One\n**Goal:** a\n\n</details>\n`;
      setup({ roadmap, milestone: 'v1.0' });
      const beforeRoadmap = roadmapBytes();
      const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
      assert.equal(result.success, false, result.output);
      assert.ok(/already shipped/.test(result.error), result.error);
      assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
    });
  }

  test('STATE milestone v2.0 (not shipped) beside a shipped v1.0 heading still allocates normally', () => {
    setup({ roadmap: SHIPPED_HEADING, milestone: 'v2.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 3);
  });

  test('STATE milestone v2.0 (not shipped) beside a shipped <details> v1.0 block still allocates normally', () => {
    setup({ roadmap: SHIPPED_IN_DETAILS, milestone: 'v2.0' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 5);
  });

  // "Shipped" is read off the heading the window actually selects, never off any
  // line that merely mentions the version: these shapes are NOT shipped milestones.
  const phaseBlock = (n, name) => `### Phase ${n}: ${name}\n**Goal:** x\n\n`;
  const FENCED_SHIPPED_EXAMPLE = `# Roadmap\n\n\`\`\`\n## v1.0 Example ✅\n\`\`\`\n\n## v1.0 Real\n\n${phaseBlock(1, 'One')}`;
  const OPEN_HEADING_CHECK_IN_PAREN = `# Roadmap\n\n## v2.1 Next (after v2.0 prep ✅)\n\n${phaseBlock(1, 'One')}`;
  const OPEN_FAILED_TITLE = `# Roadmap\n\n## v1.0 Failed Payment Recovery (in progress)\n\n${phaseBlock(1, 'One')}`;
  const FAILED_TITLE_NO_MARKER = `# Roadmap\n\n## v1.0 Failed Payment Recovery\n\n${phaseBlock(1, 'One')}`;
  const REOPENED = `# Roadmap\n\n## v1.0 Core ✅ SHIPPED\n\n${phaseBlock(1, 'One')}## v1.0 Core Reopened (in progress)\n\n${phaseBlock(2, 'Two')}`;
  const COMMENTED_SHIPPED = `# Roadmap\n\n<!-- ## v1.0 Old ✅ -->\n\n## v1.0 Real\n\n${phaseBlock(1, 'One')}`;
  const SHIPPED_V1_CURRENT_V101 = `# Roadmap\n\n## v1.0 Core ✅ SHIPPED\n\n${phaseBlock(1, 'One')}## v1.0.1 Patch\n\n${phaseBlock(2, 'Two')}`;
  const OPEN_V1_SHIPPED_V101 = `# Roadmap\n\n## v1.0 Core\n\n${phaseBlock(1, 'One')}## v1.0.1 Patch ✅ SHIPPED\n\n${phaseBlock(2, 'Two')}`;

  for (const [shape, roadmap, milestone, phaseNumber] of [
    ['a fenced shipped example above the real heading', FENCED_SHIPPED_EXAMPLE, 'v1.0', 2],
    ['an open heading with a check mark in a parenthetical about another version', OPEN_HEADING_CHECK_IN_PAREN, 'v2.1', 2],
    ['a milestone whose title contains "Failed" and carries an active marker', OPEN_FAILED_TITLE, 'v1.0', 2],
    ['a shipped heading followed by a reopened in-progress heading', REOPENED, 'v1.0', 3],
    ['a shipped heading inside an HTML comment', COMMENTED_SHIPPED, 'v1.0', 2],
    ['STATE v1.0.1 current beside a shipped v1.0 (prefix boundary)', SHIPPED_V1_CURRENT_V101, 'v1.0.1', 3],
    ['STATE v1.0 open beside a shipped v1.0.1 (prefix boundary)', OPEN_V1_SHIPPED_V101, 'v1.0', 2],
  ]) {
    test(`phase add allocates ${phaseNumber} for ${shape}`, () => {
      setup({ roadmap, milestone });
      const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
      assert.equal(result.success, true, result.error);
      assert.equal(JSON.parse(result.output).phase_number, phaseNumber);
    });
  }

  for (const [verb, run] of VERBS) {
    test(`${verb} refuses a milestone whose title merely contains "Failed" and names the remedy`, () => {
      setup({ roadmap: FAILED_TITLE_NO_MARKER, milestone: 'v1.0' });
      const beforeRoadmap = roadmapBytes();
      const result = run(tmpDir);
      assert.equal(result.success, false, `${verb} must refuse: ${result.output}`);
      assert.ok(/already shipped/.test(result.error), result.error);
      assert.ok(/rename/i.test(result.error), `message must name renaming: ${result.error}`);
      assert.ok(result.error.includes('\u{1f6a7}') && result.error.includes('(in progress)'), `message must name an active marker: ${result.error}`);
      assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
    });
  }

  test('a <details> summary heading with an unresolved STATE milestone (v9.9) refuses as unresolved, not shipped', () => {
    const roadmap = `# Roadmap\n\n## v2.0 Current\n\n${phaseBlock(4, 'Four')}<details>\n<summary>v1.0 Core</summary>\n\n${phaseBlock(1, 'One')}</details>\n`;
    setup({ roadmap, milestone: 'v9.9' });
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, false, result.output);
    assert.ok(result.error.includes('v9.9'), result.error);
    assert.ok(/no milestone heading/.test(result.error), result.error);
    assert.ok(!/already shipped/.test(result.error), result.error);
  });

  describe('the STATE milestone echoed in the refusal', () => {
    const refusalFor = (milestone) => {
      setup({ roadmap: TWO_MILESTONES, milestone });
      return runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    };

    test('control characters are escaped, not written to the terminal', () => {
      const result = refusalFor('v9.9\u001b]0;pwned\u0007\u001b[31m\u009b');
      assert.equal(result.success, false);
      // eslint-disable-next-line no-control-regex
      assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(result.error), `raw control bytes leaked: ${JSON.stringify(result.error)}`);
      assert.ok(result.error.includes('\\u001b'), `ESC must be shown escaped: ${result.error}`);
    });

    // Bidi controls, zero-width and format characters, and line separators are
    // invisible or reorder the terminal line: each must be shown as \uXXXX.
    // U+2028/U+2029 end the STATE line, so they are placed after a printable tail.
    for (const codePoint of [0x7f, 0x85, 0x9f, 0xad, 0x61c, 0x180e, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x2069, 0x206f, 0xfeff, 0xfff9, 0xfffa, 0xfffb, 0x2028, 0x2029]) {
      const hex = codePoint.toString(16).padStart(4, '0');
      test(`U+${hex.toUpperCase()} in the echoed milestone is escaped, never raw`, () => {
        const result = refusalFor(`v9.9${String.fromCharCode(codePoint)}tail`);
        assert.equal(result.success, false);
        assert.ok(!result.error.includes(String.fromCharCode(codePoint)), `raw U+${hex} leaked: ${JSON.stringify(result.error)}`);
        if (codePoint !== 0x2028 && codePoint !== 0x2029) {
          assert.ok(result.error.includes(`\\u${hex}`), `U+${hex} must be shown escaped: ${JSON.stringify(result.error)}`);
        }
      });
    }

    for (const [label, length] of [['limit-1', 79], ['limit', 80], ['limit+1', 81]]) {
      test(`a ${length}-char milestone (${label}) is ${length > 80 ? 'truncated with an ellipsis' : 'echoed whole'}`, () => {
        const milestone = `v${'9'.repeat(length - 1)}`;
        const result = refusalFor(milestone);
        assert.equal(result.success, false);
        if (length <= 80) {
          assert.ok(result.error.includes(JSON.stringify(milestone)), result.error);
        } else {
          assert.ok(!result.error.includes(milestone), 'the full over-limit value must not be echoed');
          assert.ok(result.error.includes(`${milestone.slice(0, 80)}…`), result.error);
        }
      });
    }
  });

  // An empty `milestone:` value is "no milestone field": the YAML delimiter that
  // follows it must never be read as the milestone.
  for (const [label, line] of [['empty', 'milestone:'], ['trailing space', 'milestone: ']]) {
    for (const [verb, run] of VERBS) {
      test(`${verb} with an ${label} STATE milestone value behaves as with no milestone field`, () => {
        fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), TWO_MILESTONES);
        fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), `---\n${line}\nstatus: active\n---\n\n# State\n`);
        const emptyValueRun = run(tmpDir);
        assert.equal(emptyValueRun.success, true, emptyValueRun.error);
        assert.ok(!String(emptyValueRun.error ?? '').includes('---'), `error output must not contain ---: ${emptyValueRun.error}`);

        const controlDir = createTempProject();
        try {
          fs.writeFileSync(path.join(controlDir, '.planning', 'config.json'), '{}');
          fs.writeFileSync(path.join(controlDir, '.planning', 'ROADMAP.md'), TWO_MILESTONES);
          fs.writeFileSync(path.join(controlDir, '.planning', 'STATE.md'), '---\nstatus: active\n---\n\n# State\n');
          const controlRun = run(controlDir);
          assert.equal(controlRun.success, true, controlRun.error);
          assert.deepEqual(JSON.parse(emptyValueRun.output), JSON.parse(controlRun.output));
        } finally {
          cleanup(controlDir);
        }
      });
    }
  }

  test('a literal `milestone: ---` STATE value is an unresolved milestone: phase add refuses and writes nothing', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), TWO_MILESTONES);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: ---\nstatus: active\n---\n\n# State\n');
    const beforeRoadmap = roadmapBytes();
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, false, result.output);
    assert.ok(/no milestone heading/.test(result.error), result.error);
    assert.ok(roadmapBytes().equals(beforeRoadmap), 'ROADMAP.md must be byte-identical');
    assert.deepEqual(phaseDirs(), []);
  });

  test('an empty STATE milestone value directly before the closing --- allocates normally and never echoes ---', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), TWO_MILESTONES);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone:\n---\n\n# State\n');
    const result = runGsdTools(['phase', 'add', 'New thing'], tmpDir);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.output).phase_number, 4);
    assert.ok(!String(result.error ?? '').includes('---'), `error output must not contain ---: ${result.error}`);
  });
});

describe('#5726 STATE milestone scalar fallback read', () => {
  const { readStateMilestoneScalar, classifyMilestoneScalar } = require('../gsd-core/bin/lib/roadmap-parser.cjs');

  test('a no-frontmatter `milestone: v1.0 # current` line classifies to the bare version', () => {
    const raw = readStateMilestoneScalar('milestone: v1.0 # current\n# State\n');
    assert.deepEqual(classifyMilestoneScalar(raw), { explicitNull: false, version: 'v1.0' });
  });

  test('a quoted no-frontmatter value is unquoted', () => {
    const raw = readStateMilestoneScalar('milestone: "v1.0"\n# State\n');
    assert.deepEqual(classifyMilestoneScalar(raw), { explicitNull: false, version: 'v1.0' });
  });
});

describe('#5726 closed-marker vocabulary is one source', () => {
  const { isClosedMilestoneHeading } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
  const WORDS = ['CLOSED', 'ARCHIVED', 'ABANDONED', 'SHIPPED', 'FAILED'];
  const MARKS = ['\u{2705}', '\u{1f5c4}'];

  for (const word of WORDS) {
    for (const spelling of [word, word.toLowerCase(), word[0] + word.slice(1).toLowerCase()]) {
      test(`status word ${spelling} closes a heading`, () => {
        assert.equal(isClosedMilestoneHeading(`v1.0 MVP ${spelling}`), true);
        assert.equal(isClosedMilestoneHeading(`v1.0 MVP ${spelling}x`), false);
      });
    }
  }

  for (const mark of MARKS) {
    test(`status mark U+${mark.codePointAt(0).toString(16)} closes a heading`, () => {
      assert.equal(isClosedMilestoneHeading(`${mark} v1.0 MVP`), true);
    });
  }
});

// #6643: `phase complete` dropped its three Progress-row cell updates when the phase had no row (a phase inserted
// before #6506, hand-added, or recorded by a checklist only). The row stayed missing, so the #4129 completed count and
// state.json phases[] never saw the phase. It now appends the row, in phase order, in the table's own id spelling.
// Matrix rows 1-11 of the fix run through the real CLI; the order rule also gets a fast-check property.
// Acceptance criteria: (1) insert row [row 9, #7125], (2) complete appends the row [rows 1,4], (3) stale recompute
// counts it [row 5], (4) no-table roadmaps unchanged [row 7].
describe('phase complete appends a missing Progress row (#6643)', () => {
  const HEADER = '| Phase | Plans Complete | Status | Completed |\n|-------|----------------|--------|-----------|';
  // The subprocess clock seam (src/clock.cts: GSD_TEST_MODE + GSD_NOW_MS): noon UTC, so the stamped day is exact.
  const NOW = { GSD_TEST_MODE: '1', GSD_NOW_MS: String(Date.UTC(2026, 2, 15, 12, 0, 0)), TZ: 'UTC' };
  const TODAY = '2026-03-15';

  const roadmap = ({ checklist, rows, extra = '' }) => `# Roadmap

## Phases

${checklist.join('\n')}

## Phase Details

### Phase 3: C
**Goal**: c
**Plans**: 1 plans
${extra}
## Progress

**Execution Order:**
Phases execute in numeric order: 1 → 2 → 3

${HEADER}
${rows.join('\n')}
`;

  const BASE_ROWS = ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |', '| 4. D | 0/0 | Not started | - |'];
  const BASE_LIST = ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**', '- [ ] **Phase 3: C**'];

  let dir;
  const planning = (...p) => path.join(dir, '.planning', ...p);
  const write = (text) => fs.writeFileSync(planning('ROADMAP.md'), text);
  const read = () => fs.readFileSync(planning('ROADMAP.md'), 'utf8');
  const phaseDir = (name, id) => {
    fs.mkdirSync(planning('phases', name), { recursive: true });
    fs.writeFileSync(planning('phases', name, `${id}-01-PLAN.md`), '---\nplan: 01\n---\n# Plan\n');
    fs.writeFileSync(planning('phases', name, `${id}-01-SUMMARY.md`), '---\nplan: 01\n---\n# Summary\n');
    fs.writeFileSync(planning('phases', name, `${id}-VERIFICATION.md`), '---\nstatus: passed\n---\n# V\n');
  };
  const complete = (id) => {
    const r = runGsdTools(`phase complete ${id}`, dir, NOW);
    assert.ok(r.success, r.error);
    return { result: JSON.parse(r.output) };
  };
  const rowLines = (text = read()) => text.split('\n').filter((l) => /^\|\s*\d/.test(l));
  const cells = (line) => line.split('|').slice(1, -1).map((c) => c.trim());
  const ids = (text) => rowLines(text).map((l) => /^\d+(?:\.\d+)*/.exec(cells(l)[0])[0]);

  beforeEach(() => {
    dir = createTempProject('gsd-6643-');
    fs.writeFileSync(planning('STATE.md'), '# State\n\n**Current Phase:** 03\n**Status:** Executing\nProgress: [----------] 0%\n');
    phaseDir('01-a', '01');
    phaseDir('02-b', '02');
    phaseDir('03-c', '03');
    write(roadmap({ checklist: BASE_LIST, rows: BASE_ROWS }));
  });
  afterEach(() => cleanup(dir));

  test('[row 1] a checklist-only phase gets a Complete row with counts and today, in order, and the result says so', () => {
    const { result } = complete('3');
    assert.equal(result.progress_table, 'updated');
    assert.deepEqual(ids(read()), ['1', '2', '3', '4']);
    assert.deepEqual(cells(rowLines().find((l) => /^\|\s*3\./.test(l))), ['3. C', '1/1', 'Complete', TODAY]);
    assert.match(read(), new RegExp(`- \\[x\\] \\*\\*Phase 3: C\\*\\* \\(completed ${TODAY}\\)`));
  });

  test('[row 1b] prose that mentions the phase before the checklist does not name the row', () => {
    write(roadmap({ checklist: ['Defer the rewrite until after Phase 3', 'is risky.', '', ...BASE_LIST], rows: BASE_ROWS }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. C');
  });

  test('[row 1c] a checked entry that carries its own completed stamp names the row without the stamp', () => {
    write(roadmap({ checklist: ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**', '- [x] **Phase 3: C** (completed 2026-02-01)'], rows: BASE_ROWS }));
    complete('3');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. C');
  });

  test('[row 2] a phase that has its row is updated in place: no second row, no progress_table field', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |', '| 3. C | 0/1 | In Progress | - |', '| 4. D | 0/0 | Not started | - |'] }));
    const { result } = complete('3');
    assert.ok(!('progress_table' in result));
    assert.deepEqual(ids(read()), ['1', '2', '3', '4']);
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[2], 'Complete');
  });

  test('[row 3] an unpadded row for a padded phase dir is found: updated, not duplicated; a padded table spells the new row padded', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 3. C | 0/1 | In Progress | - |'] }));
    assert.ok(!('progress_table' in complete('3').result));
    assert.equal(rowLines().length, 1);
    write(roadmap({ checklist: BASE_LIST, rows: ['| 01. A | 1/1 | Complete | 2026-01-01 |', '| 02. B | 1/1 | Complete | 2026-01-02 |', '| 04. D | 0/0 | Not started | - |'] }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(rowLines().map((l) => cells(l)[0]), ['01. A', '02. B', '03. C', '04. D']);
  });

  test('[row 3b] a lettered phase gets its row in the zero-padded spelling the table already uses (`03A`, not `3A`)', () => {
    phaseDir('03A-q', '03A');
    write(roadmap({ checklist: [...BASE_LIST, '- [ ] **Phase 3A: Q**'], rows: ['| 01. A | 1/1 | Complete | 2026-01-01 |', '| 02. B | 1/1 | Complete | 2026-01-02 |', '| 03. C | 1/1 | Complete | 2026-01-03 |', '| 04. D | 0/0 | Not started | - |'] }));
    assert.equal(complete('3A').result.progress_table, 'updated');
    assert.deepEqual(rowLines().map((l) => cells(l)[0]), ['01. A', '02. B', '03. C', '03A. Q', '04. D']);
  });

  test('[row 4] a decimal phase is placed after its parent and before the next integer phase', () => {
    phaseDir('03.1-x', '03.1');
    write(roadmap({ checklist: [...BASE_LIST, '- [ ] **Phase 3.1: X**'], rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |', '| 3. C | 1/1 | Complete | 2026-01-03 |', '| 4. D | 0/0 | Not started | - |'] }));
    assert.equal(complete('3.1').result.progress_table, 'updated');
    assert.deepEqual(rowLines().map((l) => cells(l)[0]), ['1. A', '2. B', '3. C', '3.1. X', '4. D']);
  });

  // r11 item 1: with no checklist entry the row is named from the phase's own `### Phase N:` heading, then the slug.
  test('[row 21] a heading-only phase is named from its heading with the (INSERTED) tag stripped, not from the directory slug', () => {
    write(roadmap({ checklist: ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**'], rows: BASE_ROWS }).replace('### Phase 3: C', '### Phase 3: Hotfix (INSERTED)'));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. Hotfix');
  });

  test('[row 21b] a heading-only phase with a pre-colon tag is named from the heading; a phase with no heading falls back to the slug', () => {
    write(roadmap({ checklist: ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**'], rows: BASE_ROWS }).replace('### Phase 3: C', '### Phase 3 (INSERTED): Patch'));
    complete('3');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. Patch');
    write(roadmap({ checklist: ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**'], rows: BASE_ROWS }).replace('### Phase 3: C', '### Details'));
    complete('3');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. c');
  });

  test('[row 21c] a checklist entry still outranks the heading', () => {
    write(roadmap({ checklist: BASE_LIST, rows: BASE_ROWS }).replace('### Phase 3: C', '### Phase 3: Other (INSERTED)'));
    complete('3');
    assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], '3. C');
  });

  // r11 item 2: the plan count lands under `Plans` as well as `Plans Complete`.
  test('[row 22] a table headed `Plans` takes the plan count in that column, not a dash', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 4. D | 0/0 | Not started | - |'] })
      .replace(HEADER, '| Phase | Plans | Status | Completed |\n|-------|-------|--------|-----------|'));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(cells(rowLines().find((l) => /^\|\s*3\./.test(l))), ['3. C', '1/1', 'Complete', TODAY]);
  });

  // r11 item 3: a column-aligned table keeps its alignment; an unaligned one is not padded.
  test('[row 23] a column-aligned table gets the new row padded to its cell widths; an unaligned table gets none', () => {
    const aligned = '| Phase      | Plans Complete | Status      | Completed  |\n|:-----------|:--------------:|-------------|-----------:|';
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A       | 1/1            | Complete    | 2026-01-01 |', '| 4. D       | 0/0            | Not started | -          |'] }).replace(HEADER, aligned));
    assert.equal(complete('3').result.progress_table, 'updated');
    const tableLines = read().split('\n').filter((l) => l.startsWith('|'));
    assert.equal(tableLines.length, 5);
    assert.ok(tableLines.every((l) => l.length === tableLines[0].length), tableLines.join('\n'));
    assert.deepEqual(cells(tableLines[3]), ['3. C', '1/1', 'Complete', TODAY]);
    write(roadmap({ checklist: BASE_LIST, rows: BASE_ROWS }));
    complete('3');
    assert.ok(read().includes(`\n| 3. C | 1/1 | Complete | ${TODAY} |\n`), read());
  });

  test('[row 24] an indented column-aligned table keeps its indentation on the padded row', () => {
    const aligned = '| Phase      | Plans Complete | Status      | Completed  |\n|:-----------|:--------------:|-------------|-----------:|';
    const rows = ['| 1. A       | 1/1            | Complete    | 2026-01-01 |', '| 4. D       | 0/0            | Not started | -          |'];
    write(roadmap({ checklist: BASE_LIST, rows }).replace(HEADER, aligned).replace(/^\|/gm, '  |'));
    assert.equal(complete('3').result.progress_table, 'updated');
    const tableLines = read().split('\n').filter((l) => l.trim().startsWith('|'));
    assert.equal(tableLines.length, 5);
    assert.ok(tableLines.every((l) => l.startsWith('  |')), tableLines.join('\n'));
    assert.ok(tableLines.every((l) => l.length === tableLines[0].length), tableLines.join('\n'));
  });

  test('[row 25] with both a `Plans` and a `Plans Complete` column the count goes under `Plans Complete` only', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1 | 1/1 | Complete | 2026-01-01 |'] })
      .replace(HEADER, '| Phase | Plans | Plans Complete | Status | Completed |\n|---|---|---|---|---|'));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(cells(rowLines().find((l) => /^\|\s*3\./.test(l))), ['3. C', '-', '1/1', 'Complete', TODAY]);
  });

  // r13 item 3: `insertTableRow` keys on the exact header text, so `Plans` + `Plans complete` (not the exact key) puts the count under `Plans`.
  test('[row 26] a `Plans` column beside a differently-cased `Plans complete` column takes the count under `Plans`', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1 | 1/1 | Complete | 2026-01-01 |'] })
      .replace(HEADER, '| Phase | Plans | Plans complete | Status | Completed |\n|---|---|---|---|---|'));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(cells(rowLines().find((l) => /^\|\s*3\./.test(l))), ['3. C', '1/1', '-', 'Complete', TODAY]);
  });

  // r13 item 1: the new row takes the indentation of the row it follows, padded or not.
  test('[row 27] an indented unaligned table keeps its indentation on the appended row', () => {
    write(roadmap({ checklist: BASE_LIST, rows: BASE_ROWS }).replace(/^\|/gm, '  |'));
    assert.equal(complete('3').result.progress_table, 'updated');
    const tableLines = read().split('\n').filter((l) => l.trim().startsWith('|'));
    assert.equal(tableLines.length, 6);
    assert.ok(tableLines.every((l) => l.startsWith('  |')), tableLines.join('\n'));
    assert.deepEqual(tableLines.map((l) => cells(l)[0]).slice(2), ['1. A', '2. B', '3. C', '4. D']);
  });

  test('[row 28] a table whose rows are not indented like its header gets the row indented like the row above it', () => {
    write(roadmap({ checklist: BASE_LIST, rows: BASE_ROWS }).replace(/^\| Phase/m, '  | Phase'));
    assert.equal(complete('3').result.progress_table, 'updated');
    const added = read().split('\n').find((l) => /^\s*\|\s*3\./.test(l));
    assert.ok(added.startsWith('|'), JSON.stringify(added));
    assert.deepEqual(cells(added), ['3. C', '1/1', 'Complete', TODAY]);
  });

  // r14: the indent comes from the row directly above the row's final position, not the row above the append point.
  test('[row 29] a row moved before a later phase takes the indent of the row now above it, not of the last row', () => {
    const aligned = '| Phase      | Plans Complete | Status      | Completed  |\n|:-----------|:--------------:|-------------|-----------:|';
    write(roadmap({ checklist: BASE_LIST, rows: ['  | 1. A       | 1/1            | Complete    | 2026-01-01 |', '    | 4. D       | 0/0            | Not started | -          |'] })
      .replace(HEADER, aligned.replace(/^\|/gm, '  |')));
    assert.equal(complete('3').result.progress_table, 'updated');
    const tableLines = read().split('\n').filter((l) => l.trim().startsWith('|'));
    assert.deepEqual(tableLines.map((l) => cells(l)[0]).slice(2), ['1. A', '3. C', '4. D']);
    assert.deepEqual(tableLines.map((l) => /^[ \t]*/.exec(l)[0]), ['  ', '  ', '  ', '  ', '    ']);
  });

  describe('phase add and phase insert pad and indent the new row of an indented column-aligned table', () => {
    const aligned = '| Phase      | Plans Complete | Status      | Completed  |\n|:-----------|:--------------:|-------------|-----------:|';
    const alignedRows = ['| 1. A       | 1/1            | Complete    | 2026-01-01 |', '| 2. B       | 1/1            | Complete    | 2026-01-02 |'];
    // `phase insert 1` needs phase 1's own detail section. A name wider than the aligned column widens it (see the limit tests below).
    const PHASE_ONE_DETAIL = '\n### Phase 1: A\n**Goal**: a\n**Plans**: 1 plans\n';
    const indented = () => roadmap({ checklist: BASE_LIST, rows: alignedRows, extra: PHASE_ONE_DETAIL }).replace(HEADER, aligned).replace(/^\|/gm, '  |');
    const tableLines = () => read().split('\n').filter((l) => l.trim().startsWith('|'));
    const run = (args) => {
      const r = runGsdTools(args, dir, NOW);
      assert.ok(r.success, r.error);
      return JSON.parse(r.output);
    };

    test('[row 23a] phase add', () => {
      write(indented());
      assert.equal(run(['query', 'phase.add', 'Docs sweep']).progress_table, 'updated');
      assert.equal(tableLines().length, 5);
      assert.ok(tableLines().every((l) => l.startsWith('  |')), tableLines().join('\n'));
      assert.ok(tableLines().every((l) => l.length === tableLines()[0].length), tableLines().join('\n'));
      assert.equal(cells(tableLines()[4])[0], '4. Docs sweep');
    });

    // The `Phase` column is 12 wide (` Phase      `): a row cell `4. <name>` fits while `4. <name>`.length + 2 <= 12, so the name
    // limit is 7. limit-1 and limit pad the new row; limit+1 widens the column and re-pads the header, the delimiter and every row.
    for (const [label, length] of [['limit-1', 6], ['limit', 7], ['limit+1', 8]]) {
      test(`[row 23b] phase add with a ${length}-character name (${label}) leaves the table one aligned block, then a second phase add stays aligned`, () => {
        write(indented());
        const name = 'n'.repeat(length);
        assert.equal(run(['query', 'phase.add', name]).progress_table, 'updated');
        assert.equal(tableLines().length, 5);
        assert.ok(tableLines().every((l) => l.startsWith('  |')), tableLines().join('\n'));
        assert.ok(tableLines().every((l) => l.length === tableLines()[0].length), tableLines().join('\n'));
        assert.equal(cells(tableLines()[4])[0], `4. ${name}`);
        // widened: the Phase column is exactly as wide as its longest cell + 2; not widened: the original 12 + the 2-space indent
        assert.equal(tableLines()[0].split('|')[1].length, Math.max(12, `4. ${name}`.length + 2), tableLines()[0]);
        assert.match(tableLines()[1], /^ {2}\|:-+\|:-+:\|-+\|-+:\|$/, 'the delimiter row keeps its alignment marks');
        assert.deepEqual(tableLines().slice(0, 4).map((l) => cells(l).slice(1)), [['Plans Complete', 'Status', 'Completed'], [':--------------:', '-------------', '-----------:'], ['1/1', 'Complete', '2026-01-01'], ['1/1', 'Complete', '2026-01-02']], 'the other columns keep their text');
        assert.equal(run(['query', 'phase.add', 'x']).progress_table, 'updated');
        assert.equal(tableLines().length, 6);
        assert.ok(tableLines().every((l) => l.length === tableLines()[0].length), tableLines().join('\n'));
        assert.equal(cells(tableLines()[5])[0], '5. x');
      });
    }

    test('[row 24a] phase insert', () => {
      write(indented());
      assert.equal(run(['query', 'phase.insert', '1', 'Hotfix pass']).progress_table, 'updated');
      assert.equal(tableLines().length, 5);
      assert.ok(tableLines().every((l) => l.startsWith('  |')), tableLines().join('\n'));
      assert.ok(tableLines().every((l) => l.length === tableLines()[0].length), tableLines().join('\n'));
      assert.equal(cells(tableLines()[3])[0], '1.1. Hotfix pass');
    });

    test('[row 24b] phase insert between rows indented differently takes the indent of the row above it', () => {
      write(roadmap({ checklist: BASE_LIST, rows: ['  | 1. A       | 1/1            | Complete    | 2026-01-01 |', '    | 2. B       | 1/1            | Complete    | 2026-01-02 |'], extra: PHASE_ONE_DETAIL })
        .replace(HEADER, aligned.replace(/^\|/gm, '  |')));
      assert.equal(run(['query', 'phase.insert', '1', 'Hotfix pass']).progress_table, 'updated');
      assert.deepEqual(tableLines().map((l) => cells(l)[0]).slice(2), ['1. A', '1.1. Hotfix pass', '2. B']);
      assert.deepEqual(tableLines().map((l) => /^[ \t]*/.exec(l)[0]), ['  ', '  ', '  ', '  ', '    ']);
    });
  });

  test('[row 5] with the report stale afterwards, the progress recompute still counts the completed phase', () => {
    complete('3');
    const summary = planning('phases', '03-c', '03-01-SUMMARY.md');
    fs.utimesSync(planning('phases', '03-c', '03-VERIFICATION.md'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    // A fixed instant one day after the report's, so the report reads stale without consulting the wall clock.
    fs.utimesSync(summary, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
    const status = runGsdTools(`verification status ${planning('phases', '03-c')}`, dir);
    assert.equal(JSON.parse(status.output).status, 'stale', 'precondition: the report is stale');
    const after = runGsdTools('state update-progress', dir);
    assert.ok(after.success, after.error);
    const parsed = JSON.parse(after.output);
    assert.equal(parsed.completed, 3);
    assert.equal(parsed.percent, 100, 'three Complete rows of three phases (67 while the row was missing)');
  });

  test('[row 6] state.json phases[] lists the completed phase', () => {
    complete('3');
    const state = JSON.parse(fs.readFileSync(planning('state.json'), 'utf8'));
    assert.deepEqual(state.phases.map((p) => [p.number, p.status]), [['1', 'complete'], ['2', 'complete'], ['3', 'complete'], ['4', 'pending']]);
  });

  test('[row 7] a roadmap with no Progress table keeps its behavior: checkbox flip only, no table, no progress_table field', () => {
    write(`# Roadmap\n\n## Phases\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n`);
    const { result } = complete('3');
    assert.ok(!('progress_table' in result));
    const text = read();
    assert.ok(!text.includes('|'), 'no table was invented');
    assert.ok(text.includes(`- [x] **Phase 3: C** (completed ${TODAY})`));
    assert.match(text, /\*\*Plans\*\*: 1\/1 plans complete/);
  });

  test('[row 8] the row goes into the active milestone table only, never a shipped milestone table above it', () => {
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v1.1\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\nProgress: [----------] 0%\n');
    write(`# Roadmap

## Milestones

- ✅ **v1.0 Alpha** - Phases 1-2 (shipped 2026-01-02)
- 🚧 **v1.1 Beta** - Phases 3-4 (in progress)

<details>
<summary>✅ v1.0 Alpha (Phases 1-2) - SHIPPED 2026-01-02</summary>

- [x] **Phase 1: A**
- [x] **Phase 2: B**

### Progress

${HEADER}
| 1. A | 1/1 | Complete | 2026-01-01 |
| 2. B | 1/1 | Complete | 2026-01-02 |

</details>

### 🚧 v1.1 Beta (In Progress)

- [ ] **Phase 3: C**
- [ ] **Phase 4: D**

### Phase 3: C
**Goal**: c
**Plans**: 1 plans

## Progress

${HEADER}
| 4. D | 0/0 | Not started | - |
`);
    const shippedBefore = read().split('</details>')[0];
    assert.equal(complete('3').result.progress_table, 'updated');
    const [shipped, active] = read().split('</details>');
    assert.equal(shipped, shippedBefore, 'shipped milestone untouched');
    assert.deepEqual(rowLines(active).map((l) => cells(l)[0]), ['3. C', '4. D']);
  });

  test('[row 9] phase insert on a checklist plus table adds the row (acceptance criterion 1, #7125)', () => {
    const r = runGsdTools(['query', 'phase.insert', '3', 'Hotfix'], dir);
    assert.ok(r.success, r.error);
    assert.equal(JSON.parse(r.output).progress_table, 'updated');
    assert.ok(rowLines().some((l) => /^\|\s*3\.1\./.test(l)));
  });

  test('[row 10] completing twice leaves one row and keeps its date', () => {
    complete('3');
    const first = rowLines().find((l) => /^\|\s*3\./.test(l));
    const again = runGsdTools('phase complete 3', dir, NOW);
    assert.ok(again.success, again.error);
    assert.ok(!('progress_table' in JSON.parse(again.output)));
    assert.equal(rowLines().filter((l) => /^\|\s*3\./.test(l)).length, 1);
    assert.equal(rowLines().find((l) => /^\|\s*3\./.test(l)), first);
  });

  test('[row 11] a ragged sibling row is left as written while the row is appended', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 |', '| 4. D | 0/0 | Not started | - |'] }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.ok(read().includes('\n| 2. B | 1/1 |\n'));
    assert.deepEqual(ids(read()), ['1', '2', '3', '4']);
  });

  test('[independence] a ragged row of the phase itself counts as its row: nothing is appended', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 3. C | 0/1 |', '| 4. D | 0/0 | Not started | - |'] }));
    assert.equal(complete('3').result.progress_table, 'not updated');
    assert.equal(rowLines().filter((l) => /^\|\s*3\./.test(l)).length, 1);
  });

  // Every table row, whatever its Phase-cell spelling (`rowLines` above lists only the digit-led ones).
  const allRows = (text = read()) => text.split('\n').filter((l) => /^\|\s*(?:Phase\s+)?\d/i.test(l));
  const stateJsonPhases = () => JSON.parse(fs.readFileSync(planning('state.json'), 'utf8')).phases.map((p) => [p.number, p.status]);

  test('[row 12] a word-prefixed `Phase 3: C` row is left as written and reported, and no second row is appended', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| Phase 3: C | 0/1 | In Progress | - |', '| 4. D | 0/0 | Not started | - |'] }));
    const { result } = complete('3');
    assert.equal(result.progress_table, 'not updated');
    assert.deepEqual(allRows().map((l) => cells(l)), [['1. A', '1/1', 'Complete', '2026-01-01'], ['Phase 3: C', '0/1', 'In Progress', '-'], ['4. D', '0/0', 'Not started', '-']]);
    assert.ok(result.warnings.some((w) => w.includes('Phase 3: C') && /not updated/.test(w)), JSON.stringify(result.warnings));
    assert.deepEqual(stateJsonPhases().map(([n]) => n), ['1', '3', '4'], 'the readers list phase 3 once');
  });

  test('[row 13] the row name is what the checklist entry bolds: the template shape `**Phase N: Name** - description` does not leak the description', () => {
    for (const [entry, name] of [
      ['- [ ] **Phase 3: C** - Build the thing', '3. C'],
      ['- [ ] **Phase 3: C**', '3. C'],
      ['- [ ] Phase 3: C - Build the thing', '3. C'],
      ['- [ ] **Phase 3: A - B** - Build the thing', '3. A - B'],
      ['- [ ] **Phase 3: C-D** - Build the thing', '3. C-D'],
    ]) {
      write(roadmap({ checklist: ['- [x] **Phase 1: A**', '- [x] **Phase 2: B**', entry], rows: BASE_ROWS }));
      assert.equal(complete('3').result.progress_table, 'updated', entry);
      assert.equal(cells(rowLines().find((l) => /^\|\s*3\./.test(l)))[0], name, entry);
    }
  });

  test('[row 14] the order scan reads every Phase-cell spelling: `Phase 3:` is placed before `Phase 3.1:` and `Phase 31:`', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| Phase 3.1: X | 0/1 | In Progress | - |', '| Phase 30: Z | 0/1 | In Progress | - |', '| Phase 31: Y | 0/1 | In Progress | - |'] }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(allRows().map((l) => cells(l)[0]), ['1. A', '3. C', 'Phase 3.1: X', 'Phase 30: Z', 'Phase 31: Y']);
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| Phase 31: Y | 0/1 | In Progress | - |'] }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(allRows().map((l) => cells(l)[0]), ['1. A', '3. C', 'Phase 31: Y']);
  });

  test('[row 15] #5165 side effect: a `3: C` row already Complete counts as the completed phase, so STATE keeps its later position', () => {
    // Before #6643 the `3:` spelling was not the phase's row, so the phase was not "already complete" and
    // `phase complete 3` rewound STATE.md to phase 3. The row is recognized now, like `3. C`, and STATE stays on phase 4.
    const later = '# State\n\n**Current Phase:** 04\n**Current Phase Name:** D\n**Status:** Ready to plan\nProgress: [######----] 60%\n';
    for (const cell of ['3: C', '3. C']) {
      fs.mkdirSync(planning('phases', '04-d'), { recursive: true });
      fs.writeFileSync(planning('STATE.md'), later);
      write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |', `| ${cell} | 1/1 | Complete | 2026-01-03 |`, '| 4. D | 0/0 | Not started | - |'] }));
      assert.ok(!('progress_table' in complete('3').result), cell);
      const state = fs.readFileSync(planning('STATE.md'), 'utf8');
      assert.match(state, /\*\*Current Phase:\*\* 04\b/, cell);
      assert.match(state, /\*\*Status:\*\* Ready to plan/, cell);
    }
  });

  const resetState = () => fs.writeFileSync(planning('STATE.md'), '# State\n\n**Current Phase:** 03\n**Status:** Executing\nProgress: [----------] 0%\n');
  const tableRows = (text = read()) => text.split('\n').filter((l) => l.startsWith('|')).slice(2);
  const statePhases = () => JSON.parse(fs.readFileSync(planning('state.json'), 'utf8')).phases.map((p) => `${p.number}:${p.status}`);

  test('[row 16] a hand-decorated row is the phase\'s row: updated in place and decoration kept, never a duplicate `3. C` row', () => {
    for (const cell of ['**3.** C', '~~3. C~~', '[3. C](#p3)', '*3.* C']) {
      resetState();
      write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', `| ${cell} | 0/1 | In Progress | - |`] }));
      assert.ok(!('progress_table' in complete('3').result), cell);
      const rows = tableRows();
      assert.equal(rows.length, 2, `${cell}: no appended duplicate row`);
      assert.deepEqual(cells(rows[1]), [cell, '1/1', 'Complete', TODAY], cell);
      assert.deepEqual(statePhases(), ['1:complete', '3:complete'], cell);
    }
  });

  test('[row 17] a `3) C` or `3—C` row is read as phase 3: nothing is appended and the row is reported as not updated', () => {
    for (const cell of ['3) C', '3—C']) {
      resetState();
      write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', `| ${cell} | 0/1 | In Progress | - |`] }));
      assert.equal(complete('3').result.progress_table, 'not updated', cell);
      assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['1. A', cell], cell);
      assert.deepEqual(statePhases(), ['1:complete', '3:in_progress'], `${cell}: phase 3 is listed once`);
    }
  });

  test('[row 17b] a `3A. Q` row is its own phase 3A, not phase 3: `3. C` is appended and state.json lists both', () => {
    resetState();
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 3A. Q | 0/1 | In Progress | - |'] }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['1. A', '3. C', '3A. Q'], '3 orders before 3A');
    assert.deepEqual(statePhases(), ['1:complete', '3:complete', '3A:in_progress'], 'the letter-suffixed row is a phase the readers list');
  });

  test('[row 19] the new row is ordered by the phase-id owner: after the letter-free phase, before its letter-suffixed sibling and before a digit-led custom id', () => {
    const rows = (...ids) => ids.map((id) => `| ${id} | 1/1 | Complete | 2026-01-01 |`);
    // `3` goes before `3A` and `3A` before `4`; `2` goes before `2FA` (a digit-led id with letters), which is not a number.
    write(roadmap({ checklist: BASE_LIST, rows: rows('1. A', '2. B', '3A. Q', '4. D') }));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['1. A', '2. B', '3. C', '3A. Q', '4. D']);
    // The heading declares `2FA` a custom id; without it the readers take that row's leading number, 2.
    write(`${roadmap({ checklist: ['- [x] **Phase 1: A**', '- [ ] **Phase 2: B**'], rows: rows('1. A', '2FA. Sec', '4. D') })}\n### Phase 2FA: Sec\n`);
    assert.equal(complete('2').result.progress_table, 'updated');
    assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['1. A', '2. B', '2FA. Sec', '4. D']);
  });

  test('[row 20] under milestone-prefixed ids the new row lands between `3-01` and `4-01`, whether the phase is named `3-02` or `03-02`', () => {
    fs.writeFileSync(planning('config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    for (const arg of ['3-02', '03-02']) {
      cleanup(planning('phases'));
      fs.mkdirSync(planning('phases'));
      phaseDir('03-01-a', '3-01');
      phaseDir('03-02-b', '3-02');
      phaseDir('04-01-d', '4-01');
      resetState();
      write(`# Roadmap\n\n## Phases\n\n- [x] **Phase 3-01: A**\n- [ ] **Phase 3-02: B**\n- [ ] **Phase 4-01: D**\n\n## Phase Details\n\n### Phase 3-02: B\n**Goal**: b\n**Plans**: 1 plans\n\n## Progress\n\n${HEADER}\n| 3-01. A | 1/1 | Complete | 2026-01-01 |\n| 4-01. D | 0/0 | Not started | - |\n`);
      assert.equal(complete(arg).result.progress_table, 'updated', arg);
      assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['3-01. A', '3-02. B', '4-01. D'], arg);
    }
  });

  test('[row 17c] `phase complete 3A` updates the `3A. Q` row and state.json lists phase 3A as complete', () => {
    resetState();
    phaseDir('03A-q', '03A');
    write(roadmap({
      checklist: [...BASE_LIST, '- [ ] **Phase 3A: Q**'],
      rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 3A. Q | 0/1 | In Progress | - |'],
      extra: '\n### Phase 3A: Q\n**Goal**: q\n**Plans**: 1 plans\n',
    }));
    assert.ok(!('progress_table' in complete('3A').result), 'the existing row is updated in place, nothing appended');
    assert.deepEqual(cells(tableRows()[1]), ['3A. Q', '1/1', 'Complete', TODAY]);
    assert.equal(tableRows().length, 2, 'no second row appended beside it');
    assert.ok(statePhases().includes('3A:complete'), `state.json lists 3A: ${JSON.stringify(statePhases())}`);
  });

  // One grammar, three consumers: the writers find a row by the spelling the readers count, except a word-prefixed one
  // (roadmap-progress.cts owns the cell grammar; roadmap-progress-owner.test.cjs pins the parser, this the CLI).
  const ACCEPTED_CELLS = ['3', '3.', '3:', 'Phase 3', 'Phase 3.', 'Phase 3:', '3. C', '3: C', 'Phase 3. C', 'Phase 3: C', 'phase 3: C'];
  const OTHER_PHASE_CELLS = [['30. Z', '30'], ['3.1. X', '3.1'], ['Phase 30: Z', '30'], ['Phase 3.1: X', '3.1']];

  test('[parity] `phase complete`, `roadmap update-plan-progress` and the state.json reader classify each Phase-cell spelling the same way', () => {
    for (const [cell, otherId] of [...ACCEPTED_CELLS.map((c) => [c, null]), ...OTHER_PHASE_CELLS]) {
      const text = roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', `| ${cell} | 0/1 | In Progress | - |`] });
      const rowOf = () => allRows().find((l) => cells(l)[0] === cell);
      // Each spelling starts from the same project state: the previous run advanced STATE.md.
      fs.writeFileSync(planning('STATE.md'), '# State\n\n**Current Phase:** 03\n**Status:** Executing\nProgress: [----------] 0%\n');

      write(text);
      const plan = runGsdTools('roadmap update-plan-progress 3', dir);
      assert.ok(plan.success, `${cell}: ${plan.error}`);
      const writable = otherId === null && !/^phase /i.test(cell);
      assert.equal(cells(rowOf())[1] === '1/1', writable, `update-plan-progress writes the row for ${JSON.stringify(cell)}`);

      write(text);
      const { result } = complete('3');
      const expected = writable ? undefined : otherId === null ? 'not updated' : 'updated';
      assert.equal(result.progress_table, expected, `phase complete on the row for ${JSON.stringify(cell)}`);
      assert.equal(tableRows().length, otherId === null ? 2 : 3, `a second row is appended only beside another phase's (${JSON.stringify(cell)})`);
      assert.deepEqual(stateJsonPhases().map(([n]) => n), otherId === null ? ['1', '3'] : ['1', '3', otherId], `state.json lists ${JSON.stringify(cell)}`);
    }
  });

  test('[row 18] under milestone-prefixed ids `phase complete` writes the #4129 post-completion counter from the `3-01` rows', () => {
    // The completing transaction derives completed_phases from the ROADMAP it just mutated, under the project's convention.
    // Phase 3-01's report is stale (older than its SUMMARY), so the disk count alone reads 1 of 2; the Complete rows read 2.
    fs.writeFileSync(planning('config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    cleanup(planning('phases'));
    fs.mkdirSync(planning('phases'));
    phaseDir('03-01-a', '3-01');
    phaseDir('03-02-b', '3-02');
    fs.utimesSync(planning('phases', '03-01-a', '3-01-VERIFICATION.md'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    fs.utimesSync(planning('phases', '03-01-a', '3-01-01-SUMMARY.md'), new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
    fs.writeFileSync(planning('STATE.md'), '# State\n\n**Current Phase:** 3-02\n**Status:** Executing\nCompleted Phases: 0\nTotal Phases: 2\nProgress: [----------] 0%\n');
    write(`# Roadmap\n\n## Phases\n\n- [x] **Phase 3-01: A**\n- [ ] **Phase 3-02: B**\n\n## Phase Details\n\n### Phase 3-01: A\n**Goal**: a\n**Plans**: 1 plans\n\n### Phase 3-02: B\n**Goal**: b\n**Plans**: 1 plans\n\n## Progress\n\n${HEADER}\n| 3-01. A | 1/1 | Complete | 2026-01-01 |\n| 3-02. B | 0/1 | In Progress | - |\n`);
    complete('03-02');
    const state = fs.readFileSync(planning('STATE.md'), 'utf8');
    assert.match(state, /^ {2}completed_phases: 2$/m, 'the frontmatter counter counts both Complete rows');
    assert.match(state, /^ {2}percent: 100$/m);
  });

  test('[negative] a milestone-grouped table is left as written; the skipped row is reported, naming the phase', () => {
    const grouped = ['| Milestone | Phase | Plans Complete | Status | Completed |', '|-----------|-------|----------------|--------|-----------|', '| v1.0 | 1. A | 1/1 | Complete | 2026-01-01 |'];
    write(roadmap({ checklist: BASE_LIST, rows: [] }).replace(`${HEADER}\n`, `${grouped.join('\n')}\n`));
    const progressSection = (text) => text.slice(text.indexOf('## Progress'));
    const progressBefore = progressSection(read());
    const { result } = complete('3');
    assert.equal(result.progress_table, 'not updated');
    // `phase complete` writes ROADMAP.md with one newline at the end, so the fixture's extra blank line is trimmed.
    assert.equal(progressSection(read()).trimEnd(), progressBefore.trimEnd(), 'the Progress section is unchanged apart from trailing blank lines');
    // The grouped rows lead with their milestone (`| v1.0 | 1. A |`), so `rowLines` (phase-led rows) does not see them.
    assert.equal(read().split('\n').filter((l) => /^\|\s*v1\.0\s*\|/.test(l)).length, 1);
    assert.ok(result.warnings.some((w) => /no row for phase 3\b/.test(w) && /skipped/.test(w)), JSON.stringify(result.warnings));
    assert.equal(result.has_warnings, true);
  });

  // The milestone-grouped layout: the `## Progress` section sits outside every milestone window.
  const OLD_ROWS = [['1. A', 'v4.0'], ['9. Nine', 'v5.0']];
  const groupedRoadmap = (withColumn, rows) => {
    write(`# Roadmap\n\n## v4.0 Current (In Progress)\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n\n`
      + '## v5.0 Later (Planned)\n\n- [ ] **Phase 9: Nine**\n\n### Phase 9: Nine\n\n## Progress\n\n'
      + `| Phase |${withColumn ? ' Milestone |' : ''} Plans Complete | Status | Completed |\n|---|${withColumn ? '---|' : ''}---|---|---|\n`
      + `${rows.map(([p, m]) => `| ${p} |${withColumn ? ` ${m} |` : ''} 1/1 | Complete | 2026-01-01 |`).join('\n')}\n`);
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\nProgress: [----------] 0%\n');
  };
  const phaseColumn = () => tableRows().map((l) => cells(l)[0]);
  const run = (command) => {
    const r = runGsdTools(command, dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };

  for (const withColumn of [true, false]) {
    const layout = withColumn ? 'with a Milestone column' : 'without a Milestone column';
    const newRow = (name, ...rest) => [name, ...(withColumn ? ['v4.0'] : []), ...rest];

    test(`[grouped] complete, table ${layout}: the missing row is appended and the old rows are unchanged`, () => {
      groupedRoadmap(withColumn, OLD_ROWS);
      const oldRows = tableRows();
      assert.equal(complete('3').result.progress_table, 'updated');
      assert.deepEqual(phaseColumn(), ['1. A', '3. C', '9. Nine']);
      assert.deepEqual(cells(tableRows()[1]), newRow('3. C', '1/1', 'Complete', TODAY));
      assert.deepEqual([tableRows()[0], tableRows()[2]], oldRows);
    });

    test(`[grouped] insert and add, table ${layout}: each new phase gets a row`, () => {
      groupedRoadmap(withColumn, OLD_ROWS);
      assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
      assert.equal(run('phase add Extra').progress_table, 'updated');
      assert.deepEqual(phaseColumn(), ['1. A', '3.1. Gate', '4. Extra', '9. Nine']);
      assert.deepEqual(cells(tableRows()[1]), newRow('3.1. Gate', '0/0', 'Not started', '-'));
    });
  }

  test('[grouped] an older milestone\'s row with the same number is not the phase\'s row and is not rewritten', () => {
    groupedRoadmap(true, [['3. Old', 'v3.0'], ...OLD_ROWS]);
    const older = tableRows()[0];
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.equal(tableRows()[0], older);
    assert.deepEqual(phaseColumn(), ['3. Old', '1. A', '3. C', '9. Nine']);
  });

  // The issue's own path: `phase insert` writes `3.1 | Not started` outside the sections; completing it updates that row.
  test('[grouped] insert then complete: the row naming the current milestone is updated in place, once', () => {
    groupedRoadmap(true, [['3. Old', 'v3.0'], ...OLD_ROWS]);
    const older = tableRows()[0];
    run('phase insert 3 Gate');
    phaseDir('03.1-gate', '03.1');
    assert.ok(!('progress_table' in complete('3.1').result));
    assert.equal(tableRows()[0], older, 'the v3.0 row is byte-identical');
    assert.deepEqual(cells(tableRows().find((l) => l.includes('3.1. Gate'))), ['3.1. Gate', 'v4.0', '1/1', 'Complete', TODAY]);
    const after = read();
    complete('3.1');
    assert.equal(read(), after, 'a second complete changes nothing');
  });

  const unrecorded = () => write(read().replaceAll('| 1/1 | Complete | 2026-01-01 |', '| 0/1 | In Progress | - |'));
  const BY_HAND = /set its Plans Complete, Status and Completed cells by hand/;
  const ADD_ROW = /add or label a row for the current milestone.*do not overwrite the row found/;
  for (const [label, withColumn, rows, advice] of [
    ['a `-` Milestone cell', true, [['3. C', '-']], ADD_ROW],
    ['a shipped-or-current suffix', true, [['3. C', 'v4.0-beta']], ADD_ROW],
    ['two rows naming the current milestone', true, [['3. C', 'v4'], ['3. C', 'v4.0']], BY_HAND],
    ['no Milestone column', false, [['3. C']], BY_HAND],
  ]) {
    test(`[grouped] complete with ${label} outside the milestone sections leaves the table and warns`, () => {
      groupedRoadmap(withColumn, rows);
      unrecorded();
      const before = tableRows();
      const { result } = complete('3');
      assert.deepEqual(tableRows(), before);
      assert.equal(result.progress_table, 'not updated');
      assert.ok(result.warnings.some((w) => /row for phase 3\b/.test(w) && /not updated/.test(w) && advice.test(w)), JSON.stringify(result.warnings));
    });
  }

  test('[grouped] a recorded row in a table without a `Completed` column reports nothing', () => {
    groupedRoadmap(true, [['3. C', '-']]);
    write(read().replace('| Status | Completed |', '| Status |').replace('|---|---|---|---|---|', '|---|---|---|---|').replace(' 2026-01-01 |\n', '\n'));
    const before = tableRows();
    const { result } = complete('3');
    assert.deepEqual(tableRows(), before);
    assert.ok(!('progress_table' in result), JSON.stringify(result));
    assert.ok(!(result.warnings ?? []).some((w) => /Progress table/.test(w)), JSON.stringify(result.warnings));
  });

  for (const [neighbor, spelled] of [['v4', 'v4.0'], ['4', 'v4.0'], ['**v4.0**', '**v4.0**'], ['V4.0', 'V4.0']]) {
    test(`[grouped] beside a "${neighbor}" row the new row's Milestone cell is "${spelled}", which the percent reader matches`, () => {
      groupedRoadmap(true, [['1. A', neighbor]]);
      assert.equal(complete('3').result.progress_table, 'updated');
      assert.equal(cells(tableRows().find((l) => l.includes('3. C')))[1], spelled);
    });
  }

  test('[grouped] a current-milestone row too short to take every cell, beside a `-` row, is reported', () => {
    inWindow('-');
    write(`${read().trimEnd()}\n| 3. C | v4.0 |\n`);
    const before = tableRows();
    const { result } = complete('3');
    assert.deepEqual(tableRows(), before);
    assert.equal(result.progress_table, 'not updated');
    assert.ok(result.warnings.some((w) => /row for phase 3 has fewer cells than the header/.test(w)), JSON.stringify(result.warnings));
  });

  test('[grouped] a word-prefixed row that names no milestone asks for a current-milestone row, not an overwrite', () => {
    groupedRoadmap(true, [['Phase 3: C', '-']]);
    unrecorded();
    const before = tableRows();
    const { result } = complete('3');
    assert.deepEqual(tableRows(), before);
    assert.equal(result.progress_table, 'not updated');
    assert.ok(result.warnings.some((w) => w.includes('Phase 3: C') && ADD_ROW.test(w)), JSON.stringify(result.warnings));
  });

  // A shipped section with its own `## Progress` table ahead of the current one; `rows` null writes no later table.
  const SHIPPED = '## v3.0 Old (Shipped)\n\n- [x] **Phase 3: Old**\n\n## Progress\n\n'
    + '| Phase | Milestone | Plans Complete | Status | Completed |\n|---|---|---|---|---|\n| 3. Old | v3.0 | 1/1 | Complete | 2025-01-01 |\n\n';
  const twoTables = (rows) => {
    groupedRoadmap(true, rows ?? []);
    const text = read().replace('## v4.0 Current', `${SHIPPED}## v4.0 Current`);
    write(rows ? text : text.slice(0, text.lastIndexOf('## Progress')));
  };
  const shippedPart = () => read().split('## v4.0 Current')[0];

  for (const [label, rows] of [
    ['has its row', [['1. A', 'v4.0'], ['3. C', 'v4.0']]],
    ['lacks its row', [['1. A', 'v4.0']]],
  ]) {
    test(`[grouped] a shipped section's table is left alone when the shared table ${label}`, () => {
      twoTables(rows);
      write(read().replace('| 3. C | v4.0 | 1/1 | Complete | 2026-01-01 |', '| 3. C | v4.0 | 0/1 | In Progress | - |'));
      const shipped = shippedPart();
      complete('3');
      assert.equal(shippedPart(), shipped, 'the shipped section is byte-identical');
      const own = tableRows().slice(1).map((l) => cells(l)).filter((c) => c[0] === '3. C');
      assert.deepEqual(own, [['3. C', 'v4.0', '1/1', 'Complete', TODAY]]);
    });
  }

  // Two Progress tables, each another milestone's own: the shipped one, and a planned milestone's closing one.
  const FOREIGN = 'Progress table row for phase 3 was not written: no Progress table in ROADMAP.md names the current milestone or can be taken for the shared one, so add the row by hand to the table of the current milestone, or give it its own `## Progress` table';
  const foreignTables = () => {
    groupedRoadmap(true, [['9. Nine', 'v5.0']]);
    write(read().replace('## v4.0 Current', `${SHIPPED}## v4.0 Current`));
  };
  const progressWarnings = (result) => (result.warnings ?? []).filter((w) => /Progress table/.test(w));

  test('[grouped] with every table another milestone\'s own, complete writes no row and says which table to add it to', () => {
    foreignTables();
    const before = tableRows();
    const { result } = complete('3');
    assert.deepEqual(tableRows(), before);
    assert.equal(result.progress_table, 'not updated');
    assert.deepEqual(progressWarnings(result), [FOREIGN]);
  });

  test('[grouped] insert and add leave a planned milestone\'s own closing table and the shipped table as they are', () => {
    foreignTables();
    const before = tableRows();
    assert.equal(run('phase insert 3 Gate').progress_table, 'not updated');
    assert.equal(run('phase add Extra').progress_table, 'not updated');
    assert.deepEqual(tableRows(), before);
  });

  test('[grouped] insert and add write the shared table, never a shipped section\'s', () => {
    twoTables([['1. A', 'v4.0']]);
    const shipped = shippedPart();
    assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
    assert.equal(run('phase add Extra').progress_table, 'updated');
    assert.equal(shippedPart(), shipped);
    // `tableRows` drops only the first table's header and separator, so the second table's are filtered here.
    assert.deepEqual(phaseColumn().filter((c) => c !== 'Phase' && !/^-+$/.test(c)), ['3. Old', '1. A', '3.1. Gate', '4. Extra']);
  });

  test('[grouped] the new id is spelled as the table that is written spells it, not as an earlier shipped table does', () => {
    twoTables([['1. A', 'v4.0']]);
    write(read().replace('| 3. Old |', '| 03. Old |'));
    run('phase insert 3 Gate');
    assert.ok(tableRows().some((l) => cells(l)[0] === '3.1. Gate'), read());
  });

  // #6643: one Progress section is the shared table wherever it stands, here ahead of the milestone added after it.
  for (const [label, wrap] of [
    ['a shipped section', (s) => s],
    ['a shipped section inside <details>', (s) => `<details>\n<summary>v3.0 Old (Shipped)</summary>\n\n${s}\n</details>\n\n`],
    ['two planned milestones', (s) => s.replace('v3.0 Old (Shipped)', 'v5.0 Later (Planned)')],
  ]) {
    for (const withColumn of [true, false]) {
      const layout = `${label}, ${withColumn ? 'with' : 'without'} a Milestone column`;
      const cell = (v) => (withColumn ? [v] : []);
      const oneTable = () => {
        const table = `## Progress\n\n| Phase |${withColumn ? ' Milestone |' : ''} Plans Complete | Status | Completed |\n|---|${withColumn ? '---|' : ''}---|---|---|\n`
          + `| 1. Old |${withColumn ? ' v3.0 |' : ''} 1/1 | Complete | 2025-01-01 |\n\n`;
        const next = label === 'two planned milestones' ? '## v6.0 Far (Planned)\n\n- [ ] **Phase 30: Far**\n\n' : '';
        // Only the milestone section is wrapped: the table stays outside the <details>.
        write(`# Roadmap\n\n${wrap('## v3.0 Old (Shipped)\n\n- [x] **Phase 1: Old**\n\n')}${table}`
          + `## v4.0 Current (In Progress)\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n\n${next}`);
        fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\n');
      };
      const rowOf = (name) => {
        const line = read().split('\n').find((l) => l.startsWith(`| ${name} |`));
        return line === undefined ? null : cells(line);
      };

      test(`[one table] complete writes it: ${layout}`, () => {
        oneTable();
        assert.equal(complete('3').result.progress_table, 'updated');
        assert.deepEqual(rowOf('3. C'), ['3. C', ...cell('v4.0'), '1/1', 'Complete', TODAY]);
      });

      test(`[one table] insert and add write it: ${layout}`, () => {
        oneTable();
        assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
        assert.equal(run('phase add Extra').progress_table, 'updated');
        assert.notEqual(rowOf('3.1. Gate'), null, read());
        assert.ok(/^\| \d+\. Extra \|/m.test(read()), read());
      });
    }
  }

  test('[grouped] state.json lists the phases of every Progress table, in document order', () => {
    twoTables([['1. A', 'v4.0']]);
    complete('3');
    assert.deepEqual(stateJsonPhases().map(([n]) => n), ['3', '1', '3']);
  });

  // #6643: ROADMAPs with `v4.0` current; `progress` is one Progress section, with or without a `Milestone` column.
  const progress = (withColumn, rows) => `## Progress\n\n| Phase |${withColumn ? ' Milestone |' : ''} Plans Complete | Status | Completed |\n|---|${withColumn ? '---|' : ''}---|---|---|\n`
    + rows.map(([name, version]) => `| ${name} |${withColumn ? ` ${version} |` : ''} 1/1 | Complete | 2025-01-01 |\n`).join('') + '\n';
  const V3 = '## v3.0 Old (Shipped)\n\n- [x] **Phase 1: A**\n\n';
  const V4 = `## v4.0 Current (In Progress)\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n\n`;
  const V5 = '## v5.0 Later (Planned)\n\n- [ ] **Phase 20: T**\n\n';
  const ARCHIVED = (withColumn) => '<details>\n<summary>v2.0 Older (Shipped)</summary>\n\n## v2.0 Older (Shipped)\n\n- [x] **Phase 0.5: Zero**\n\n'
    + `${progress(withColumn, [['0.5. Zero', 'v2.0']])}</details>\n\n`;
  const current = (body) => {
    write(`# Roadmap\n\n${body}`);
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\n');
  };

  test('[two tables without a Milestone column] state.json lists the phases of both', () => {
    current(V3 + progress(false, [['1. A']]) + V4 + V5 + progress(false, [['4. D']]));
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.deepEqual(stateJsonPhases().map(([n]) => n), ['1', '3', '4']);
  });

  for (const [label, body, written] of [
    ['an archived table and one visible shared table, grouped', ARCHIVED(true) + V3 + progress(true, [['1. A', 'v3.0'], ['20. T', 'v5.0']]) + V4 + V5,
      ['0.5. Zero', '1. A', '20. T', '3. C']],
    ['an archived table and one visible shared table, plain', ARCHIVED(false) + V3 + progress(false, [['1. A']]) + V4, ['0.5. Zero', '1. A', '3. C']],
  ]) {
    test(`[shared table] ${label}: the row is written and nothing is warned`, () => {
      current(body);
      const { result } = complete('3');
      assert.equal(result.progress_table, 'updated');
      assert.deepEqual(progressWarnings(result), []);
      assert.deepEqual(rowLines().map((l) => cells(l)[0]), written);
    });
  }

  test('[two tables] a table of mixed rows ahead of a later milestone is not taken for the shared one: complete writes no row and warns once', () => {
    current(V3 + progress(true, [['1. A', 'v3.0'], ['20. T', 'v5.0']]) + V4 + V5 + progress(true, [['21. U', 'v5.0']]));
    const before = rowLines();
    const { result } = complete('3');
    assert.equal(result.progress_table, 'not updated');
    assert.deepEqual(rowLines(), before);
    assert.deepEqual(progressWarnings(result), [FOREIGN]);
  });

  // #6643: only the table with a row of the current milestone, else the closing one, is written.
  for (const [label, shipped, closing] of [
    ['Q: shipped "v3", the closing table spells the current milestone "v4"', [['1. A', 'v3']], [['3. C', 'v4'], ['20. T', 'v5']]],
    ['Q2: shipped "v2.0" and "v3.0", the closing table spells the current milestone "v4"', [['0.5. Zero', 'v2.0'], ['1. A', 'v3.0']], [['3. C', 'v4'], ['20. T', 'v5']]],
    ['K: shipped "v2.0" and "v3.0", the closing table has no current row', [['0.5. Zero', 'v2.0'], ['1. A', 'v3.0']], [['1. A', 'v3.0'], ['20. T', 'v5.0']]],
    ['J: the shipped rows name only an earlier milestone', [['0.5. Zero', 'v2.0']], [['1. A', 'v3.0'], ['20. T', 'v5.0']]],
  ]) {
    for (const [command, act, row] of [
      ['phase complete', () => complete('3'), /^\| 3\. C \| v4(?:\.0)? \| 1\/1 \| Complete /m],
      ['phase insert', () => run('phase insert 3 Gate'), /^\| 3\.1\. Gate \|/m],
      ['phase add', () => run('phase add Extra'), /^\| \d+\. Extra \|/m],
    ]) {
      test(`[two tables] ${command} writes the closing table only, ${label}`, () => {
        current(V3 + progress(true, shipped) + V4 + V5 + progress(true, closing).replace(/(\| 3\. C \| v4 \|).*\n/, '$1 0/1 | In Progress | - |\n'));
        const before = read().split('## v4.0 Current')[0];
        act();
        assert.equal(read().split('## v4.0 Current')[0], before, 'the shipped table is byte-identical');
        assert.match(read().split('## v5.0 Later')[1], row);
      });
    }
  }

  test('[commented table] state.json does not list the rows of a Progress section inside an HTML comment', () => {
    current(progress(true, [['1. A', 'v4.0']]) + V4 + `<!--\n${progress(true, [['99. Example', 'v9.0']])}-->\n`);
    run('phase insert 3 Gate');
    assert.deepEqual(stateJsonPhases().map(([n]) => n), ['1', '3.1']);
  });

  // #6643: an example table, commented out or inside a code fence, is never written.
  for (const [kind, open, close] of [['commented', '<!--\n', '-->\n'], ['fenced', '```md\n', '```\n']]) {
    for (const [command, act, row] of [
      ['phase complete', () => complete('3').result, /^\| 3\. C \| v4\.0 \| 1\/1 \| Complete /],
      ['phase insert', () => run('phase insert 3 Gate'), /^\| 3\.1\. Gate \|/],
      ['phase add', () => run('phase add Extra'), /^\| \d+\. Extra \|/],
    ]) {
      test(`[${kind} table] ${command} writes one row, in the real table, and leaves the example`, () => {
        const example = `${open}${progress(true, [['99. Example', 'v9.0']])}${close}`;
        current(progress(true, [['1. A', 'v4.0']]) + V4 + example);
        assert.equal(act().progress_table, 'updated');
        const at = read().indexOf(open);
        assert.equal(read().slice(at, at + example.length), example);
        const written = read().split('\n').filter((l) => row.test(l));
        assert.equal(written.length, 1, read());
        assert.ok(read().indexOf(written[0]) < read().indexOf('## v4.0 Current'), read());
      });

      for (const withColumn of [true, false]) {
        test(`[${kind} table] ${command} writes no row when the only table is an example ${withColumn ? 'with' : 'without'} a Milestone column`, () => {
          const example = `${open}${progress(withColumn, [['99. Example', 'v9.0']])}${close}`;
          current(V4 + example);
          const tableText = () => read().split('\n').filter((l) => l.startsWith('|'));
          const before = tableText();
          // `phase complete` omits `progress_table` when no table takes or refuses a row.
          assert.equal(act().progress_table, command === 'phase complete' ? undefined : 'not updated');
          assert.deepEqual(tableText(), before);
          const at = read().indexOf(open);
          assert.equal(read().slice(at, at + example.length), example);
        });
      }
    }
  }

  test('[property] progressWriteRange takes the current milestone\'s table, never one whose rows all name its own other milestone', () => {
    const { progressWriteRange } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    const { progressSections, locateRoadmapProgress } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
    const row = fc.record({ of: fc.nat(3), spelled: fc.constantFrom('vN', 'vN.0', '-') });
    const table = fc.record({ kind: fc.constantFrom('none', 'grouped', 'plain'), rows: fc.array(row, { maxLength: 3 }) });
    const layout = fc.record({ top: table, owns: fc.array(table, { minLength: 2, maxLength: 4 }), at: fc.nat(3), closing: table });
    fc.assert(fc.property(layout, ({ top, owns, at, closing }) => {
      const cur = at % owns.length;
      const render = ({ kind, rows }) => (kind === 'none' ? '' : progress(kind === 'grouped',
        rows.map((r, i) => [`${i + 1}. X`, r.spelled.replace('N', String((r.of % owns.length) + 1))])));
      const raw = `# Roadmap\n\n${render(top)}${owns.map((own, i) => `## v${i + 1}.0 M${i + 1}\n\n- [ ] **Phase ${i + 1}: P**\n\n${render(own)}`).join('')}${render(closing)}`;
      fs.writeFileSync(planning('STATE.md'), `---\nmilestone: v${cur + 1}.0\n---\n# State\n`);
      const range = progressWriteRange(raw, { visible: raw, restore: (text) => text }, stubProjectContext(dir), `v${cur + 1}.0`);
      const sections = progressSections(raw).map((s) => {
        const { table: found, rows } = locateRoadmapProgress(s.text);
        const named = found?.columns.includes('Milestone') ? rows.map((r) => r['Milestone']).filter((c) => c !== '-') : [];
        // The index of the milestone heading above the section, -1 for none.
        return { at: s.at, owner: raw.slice(0, s.at).split('\n## v').length - 2, named: named.map((c) => Number(c.slice(1)) - 1) };
      });
      if (sections.length <= 1) return assert.equal(range, undefined, raw);
      // A table inside the current milestone's section comes before one that only names it.
      const wanted = sections.find((s) => s.owner === cur) ?? sections.find((s) => s.named.includes(cur));
      if (wanted) assert.equal(range?.start, wanted.at, raw);
      if (range === null) return;
      const chosen = sections.find((s) => s.at === range.start);
      assert.ok(chosen, raw);
      if (chosen.owner >= 0 && chosen.owner !== cur && chosen.named.length > 0) assert.ok(!chosen.named.every((m) => m === chosen.owner), raw);
    }));
  });

  test('[restarted numbers] a shipped milestone\'s own row of the same number is not the completion: warned, no table changed', () => {
    current(V3 + progress(false, [['1. A'], ['3. OldThree']]) + V4 + V5 + progress(false, [['20. T']]) + '## v6.0 Far (Planned)\n\n- [ ] **Phase 30: F**\n\n');
    const before = rowLines();
    const { result } = complete('3');
    assert.deepEqual(rowLines(), before);
    assert.equal(result.progress_table, 'not updated');
    assert.deepEqual(progressWarnings(result), [FOREIGN]);
  });

  // A `# v4.0` window that holds the Progress table itself.
  const inWindow = (cell, extra = '') => {
    write(`# Roadmap\n\n# v4.0 Current\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n${extra}**Plans**: 1 plans\n\n`
      + `## Progress\n\n| Phase | Milestone | Plans Complete | Status | Completed |\n|---|---|---|---|---|\n| 3. C | ${cell} | 0/1 | In Progress | - |\n`);
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\n');
  };

  for (const [label, withColumn, rows] of [
    ['a `-` Milestone cell', true, [['3. C', '-']]],
    ['two rows naming no milestone', true, [['3. C', '-'], ['3. C', 'Core']]],
    ['no Milestone column', false, [['3. C']]],
  ]) {
    test(`[grouped] complete with ${label} already recording the completion reports nothing`, () => {
      groupedRoadmap(withColumn, rows);
      const before = tableRows();
      const { result } = complete('3');
      assert.deepEqual(tableRows(), before);
      assert.ok(!('progress_table' in result), JSON.stringify(result));
      assert.ok(!(result.warnings ?? []).some((w) => /Progress table/.test(w)), JSON.stringify(result.warnings));
    });
  }

  for (const [label, cell] of [['the plan count', '| 0/1 | Complete | 2026-01-01 |'], ['the status', '| 1/1 | In Progress | 2026-01-01 |'], ['the date', '| 1/1 | Complete | - |']]) {
    test(`[grouped] a row that differs only in ${label} is still reported`, () => {
      groupedRoadmap(true, [['3. C', '-']]);
      write(read().replace('| 1/1 | Complete | 2026-01-01 |', cell));
      assert.equal(complete('3').result.progress_table, 'not updated');
    });
  }

  // A row naming the current milestone is the phase's row, ahead of one that names none.
  for (const unnamed of ['-', 'Core']) {
    test(`[grouped] outside the sections, the row naming the current milestone is updated beside a "${unnamed}" row`, () => {
      groupedRoadmap(true, [['3. C', unnamed], ['3. C', 'v4.0']]);
      unrecorded();
      const other = tableRows()[0];
      assert.ok(!('progress_table' in complete('3').result));
      assert.equal(tableRows()[0], other);
      assert.deepEqual(cells(tableRows()[1]), ['3. C', 'v4.0', '1/1', 'Complete', TODAY]);
    });

    test(`[grouped] inside the window, the row naming the current milestone is updated beside a "${unnamed}" row`, () => {
      inWindow(unnamed);
      write(`${read().trimEnd()}\n| 3. C | v4.0 | 0/1 | In Progress | - |\n`);
      const other = tableRows()[0];
      assert.ok(!('progress_table' in complete('3').result));
      assert.equal(tableRows()[0], other);
      assert.deepEqual(cells(tableRows()[1]), ['3. C', 'v4.0', '1/1', 'Complete', TODAY]);
    });
  }

  // Sibling milestones that differ only by a suffix, with the table outside the sections and inside the current one.
  const siblings = (inside) => {
    write('# Roadmap\n\n## v8.0-A Old (Shipped)\n\n- [x] **Phase 3: Old**\n\n## v8.0-B Current (In Progress)\n\n'
      + `${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n\n`
      + (inside ? '' : '## v5.0 Later (Planned)\n\n- [ ] **Phase 9: Nine**\n\n')
      + '## Progress\n\n| Phase | Milestone | Plans Complete | Status | Completed |\n|---|---|---|---|---|\n| 3. Old | v8.0-A | 5/5 | Complete | 2025-01-01 |\n');
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v8.0-B\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\n');
  };
  for (const inside of [false, true]) {
    const where = inside ? 'inside the current section' : 'outside the sections';

    test(`[grouped] ${where}, a sibling milestone's row is left and the current milestone gets its own`, () => {
      siblings(inside);
      const older = tableRows()[0];
      assert.equal(complete('3').result.progress_table, 'updated');
      assert.ok(tableRows().includes(older));
      assert.deepEqual(cells(tableRows().find((l) => l !== older)), ['3. C', 'v8.0-B', '1/1', 'Complete', TODAY]);
    });

    test(`[grouped] ${where}, phase insert labels the new row with the current milestone, not its sibling`, () => {
      siblings(inside);
      assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
      assert.equal(cells(tableRows().find((l) => l.includes('3.1. Gate')))[1], 'v8.0-B');
    });
  }

  for (const cell of ['Core', 'M4', '-', '', 'v4', '4.0', 'v4.0 Core', '[v4.0](#v40)', '**v4.0**', '`v4.0`', 'v3.0-v4.0', 'v3.0-4.0',
    '4.5 weeks', '12.5%', 'Q1 2026.1', '3.0 Core', '<a href="v3.0">Core</a>', 'v4.0-beta', 'v4.0rc1']) {
    test(`[grouped] a row with Milestone cell "${cell}" is the phase's row, updated in place`, () => {
      inWindow(cell);
      assert.ok(!('progress_table' in complete('3').result));
      assert.deepEqual(tableRows().map((l) => cells(l)), [['3. C', cell, '1/1', 'Complete', TODAY]]);
    });
  }

  // Whole tokens: the number and its suffix are compared together, and `v4` equals `v4.0` only without a suffix.
  for (const [current, expected, cellsUnderTest] of [
    ['v4.0', 'this', ['v4', 'V4.0', 'v4.0.0', '4.0', '4', '**4.0**', '[v4.0](ms/v3.0.md)', 'v3.0 / v4.0']],
    // A range holds two versions: a suffix ends before another one.
    ['v4.0', 'this', ['v3.0-v4.0', 'v3-v4', 'v3.0-4.0', 'v3.0_v4.0', 'v3.0–v4.0', 'v4.0-v5.0', '**v3.0-4.0**', 'v2.0-3.0-4.0']],
    ['v3.0', 'this', ['v3.0-4.0', 'v3.0-v4.0']],
    ['v5.0', 'other', ['v3.0-v4.0', 'v3.0-4.0']],
    ['v4.0', 'unnamed', ['v4.0-beta', 'v4.0rc1', 'v4.0-A', 'v4.x', '3', '2026', '4.5 weeks', '12.5%', 'Q1 2026.1', '3.0 Core', '<a href="v3.0">Core</a>']],
    ['v4.0', 'other', ['v4.0.1', 'v4.1b', 'v3.0x', 'v10.0', '3.0', '__v3.0__', 'v3.0.', 'Core v3.0']],
    ['v1.0', 'other', ['v10.0']],
    ['v1.1', 'other', ['v1.10']],
    ['v8.0-B', 'this', ['v8.0-B', 'V8.0-b']],
    ['v8.0-B', 'other', ['v8.0-A']],
    ['v8.0-B', 'unnamed', ['v8.0', '8.0']],
    ['v8.0', 'unnamed', ['v8.0-B']],
    // A range covers the milestones between its ends; a numbered suffix is part of its version.
    ['v4.0', 'this', ['v3.0-v5.0', 'v3-5', 'v3.0 - 5.0']],
    ['v1.0-2024.2', 'other', ['v1.0-2024.1']],
    ['v1.0-rc.1.3', 'other', ['v1.0-rc.1.2']],
    ['Core', 'this', ['Core', '**Core**']],
    ['Core', 'unnamed', ['v3.0', '-', '']],
  ]) {
    test(`[grouped] seen from "${current}", these Milestone cells are "${expected}"`, () => {
      const { milestoneCellRelation } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
      for (const cell of cellsUnderTest) assert.equal(milestoneCellRelation(cell, current), expected, cell);
    });
  }

  // A quadratic pattern takes billions of steps at this size.
  test('[grouped] an 80000-character Milestone cell is read in linear time', () => {
    const { milestoneCellRelation } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
    const n = 80000;
    for (const [cell, expected] of [[']('.repeat(n / 2), 'unnamed'], [`v1${'.0'.repeat(n / 2)}.1`, 'other'], [`v4${'.0'.repeat(n / 2)}`, 'this']]) {
      assert.equal(milestoneCellRelation(cell, 'v4.0'), expected, `${cell.slice(0, 8)}...`);
    }
  });

  test('[property] a whole version token equals itself in every decoration and a different one is never `this`', () => {
    const { milestoneCellRelation } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
    const token = fc.record({
      numbers: fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 1, maxLength: 3 }),
      suffix: fc.constantFrom('', '-A', '-B', '-beta', '-beta.1', 'rc1', 'b'),
    });
    const spell = ({ numbers, suffix }) => `v${numbers.join('.')}${suffix}`;
    // `v4` and `v4.0` are one token when neither has a suffix.
    const identity = ({ numbers, suffix }) => (suffix === '' ? numbers.join('.').replace(/(\.0)+$/, '') : `${numbers.join('.')}${suffix.toLowerCase()}`);
    const decoration = fc.constantFrom(
      (t) => t, (t) => `**${t}**`, (t) => `__${t}__`, (t) => `\`${t}\``, (t) => `[${t}](ms/v99.md)`,
      (t) => `<b>${t}</b>`, (t) => `${t} (current)`, (t) => `Core ${t}`, (t) => `${t}.`,
    );
    fc.assert(fc.property(token, token, decoration, (a, b, decorate) => {
      assert.equal(milestoneCellRelation(decorate(spell(a)), spell(a)), 'this');
      if (identity(a) !== identity(b)) assert.notEqual(milestoneCellRelation(decorate(spell(a)), spell(b)), 'this');
    }));
  });

  for (const cell of ['v3.0', '3.0', 'v3', '**v3.0**', '[v3.0](#v30)', 'v3.0 Legacy', 'v4.0.1', 'v10.0']) {
    test(`[grouped] a row with Milestone cell "${cell}" is another milestone's and stays byte-identical`, () => {
      inWindow(cell);
      const other = tableRows()[0];
      assert.equal(complete('3').result.progress_table, 'updated');
      assert.ok(tableRows().includes(other));
      assert.equal(tableRows().length, 2);
    });
  }

  test('[grouped] a `Depends on` mention does not claim another phase for the current milestone', () => {
    inWindow('v4.0', '**Depends on**: Phase 2 (B)\n');
    write(read().replace('- [x] **Phase 2: B**\n', '') + '| 2. B | v3.0 | 0/1 | In Progress | - |\n');
    assert.ok(!('progress_table' in complete('2').result));
    assert.deepEqual(tableRows().map((l) => cells(l)[0]), ['3. C', '2. B']);
    assert.equal(cells(tableRows()[1])[3], 'Complete');
  });

  // The readers count `3-01. C` as phase 3 under the default convention (`leadingInteger`); the writers' row finder does not
  // find it. The phase has its row, so none is appended: a second row would list phase 3 twice.
  test('[negative] a row the readers count as the phase but the writers cannot find is not duplicated; the row is reported as not updated', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |', '| 3-01. C | 0/1 | Planned | - |'] }));
    const { result } = complete('3');
    assert.equal(result.progress_table, 'not updated');
    assert.deepEqual(rowLines().map((l) => cells(l)[0]), ['1. A', '2. B', '3-01. C'], 'no row was appended');
    assert.deepEqual(cells(rowLines()[2]), ['3-01. C', '0/1', 'Planned', '-'], 'the unfindable row was not rewritten');
    const state = JSON.parse(fs.readFileSync(planning('state.json'), 'utf8'));
    assert.deepEqual(state.phases.map((p) => p.number), ['1', '2', '3'], 'state.json lists phase 3 once');
    assert.ok(result.warnings.some((w) => w.includes('3-01. C') && /phase 3\b/.test(w) && /not updated/.test(w)), JSON.stringify(result.warnings));
    assert.equal(result.has_warnings, true);
  });

  // The reader scan covers the phase table's own lines: a second table under the same heading is not the phase's row.
  test('[negative] a second table under Progress holding a `3. ...` line is not the phase\'s row: the row is appended and reported updated', () => {
    const second = '\n| Item | Estimate |\n|------|----------|\n| 3. Three (old estimate) | 4 |\n';
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 2. B | 1/1 | Complete | 2026-01-02 |'] }) + second);
    const { result } = complete('3');
    assert.equal(result.progress_table, 'updated');
    assert.ok(!(result.warnings ?? []).some((w) => /not updated/.test(w)), JSON.stringify(result.warnings));
    assert.deepEqual(rowLines().map((l) => cells(l)[0]).slice(0, 3), ['1. A', '2. B', '3. C']);
    assert.ok(read().endsWith(second), 'the second table is untouched');
  });

  test('[property] the appended row lands in phase order for any set of other phase ids', () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: 10, max: 60 }),
      (others, target) => {
        fc.pre(!others.includes(target));
        const pad = (n) => String(n).padStart(2, '0');
        const sorted = [...others].sort((a, b) => a - b);
        phaseDir(`${pad(target)}-t`, pad(target));
        write(`# Roadmap\n\n## Phases\n\n- [ ] **Phase ${target}: T**\n\n## Progress\n\n${HEADER}\n${sorted.map((n) => `| ${n}. P | 1/1 | Complete | 2026-01-01 |`).join('\n')}\n`);
        const r = runGsdTools(`phase complete ${target}`, dir);
        assert.ok(r.success, r.error);
        const order = rowLines().map((l) => Number(cells(l)[0].split('.')[0]));
        assert.deepEqual(order, [...others, target].sort((a, b) => a - b));
        cleanup(planning('phases', `${pad(target)}-t`));
      },
    ), { numRuns: 12 });
  });

  test('[property] under milestone-prefixed ids the appended row lands in `M-NN` order for any set of other phase ids', () => {
    fs.writeFileSync(planning('config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    cleanup(planning('phases'));
    fs.mkdirSync(planning('phases'));
    const pad = (n) => String(n).padStart(2, '0');
    const idArb = fc.tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 1, max: 30 }));
    const key = ([m, n]) => m * 100 + n;
    fc.assert(fc.property(
      fc.uniqueArray(idArb, { minLength: 1, maxLength: 6, selector: key }),
      idArb,
      (others, target) => {
        fc.pre(!others.some((o) => key(o) === key(target)));
        const spell = ([m, n]) => `${m}-${pad(n)}`;
        const sorted = [...others].sort((a, b) => key(a) - key(b));
        const name = `${pad(target[0])}-${pad(target[1])}-t`;
        phaseDir(name, spell(target));
        write(`# Roadmap\n\n## Phases\n\n- [ ] **Phase ${spell(target)}: T**\n\n## Progress\n\n${HEADER}\n${sorted.map((id) => `| ${spell(id)}. P | 1/1 | Complete | 2026-01-01 |`).join('\n')}\n`);
        resetState();
        const r = runGsdTools(`phase complete ${pad(target[0])}-${pad(target[1])}`, dir);
        assert.ok(r.success, r.error);
        assert.deepEqual(tableRows().map((l) => cells(l)[0].split('.')[0]), [...others, target].sort((a, b) => key(a) - key(b)).map(spell));
        cleanup(planning('phases', name));
      },
    ), { numRuns: 12 });
  });

  const EFFORT = '## Effort\n\n| Phase | Plans | Owner |\n|---|---|---|\n| 1 | 4 | Ann |\n';
  const HEAD_ONLY = `# Roadmap\n\n## Phases\n\n${BASE_LIST.join('\n')}\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n`;

  test('[row 30] a table that is not the Progress table (no Progress heading, no Status column) takes no row', () => {
    write(`${HEAD_ONLY}\n${EFFORT}`);
    const { result } = complete('3');
    assert.ok(!('progress_table' in result), JSON.stringify(result));
    assert.ok(read().endsWith(EFFORT), read());
  });

  test('[row 30b] with an Effort table and a Progress table, the row is added to the Progress table only', () => {
    write(`${HEAD_ONLY}\n${EFFORT}\n## Progress\n\n${HEADER}\n| 1. A | 1/1 | Complete | 2026-01-01 |\n`);
    assert.equal(complete('3').result.progress_table, 'updated');
    assert.ok(read().includes(EFFORT), 'the Effort table is unchanged');
    assert.deepEqual(rowLines(read().split('## Progress')[1]).map((l) => cells(l)[0]), ['1. A', '3. C']);
  });

  const SETUP_ROWS = ['| 01-setup | 1/1 | Complete | 2026-01-01 |', '| 03-ui | 0/1 | Planned | - |'];

  test('[row 31] under default naming a `03-ui` row is phase 3: complete appends no second row and state.json lists 3 once', () => {
    write(roadmap({ checklist: BASE_LIST, rows: SETUP_ROWS }));
    assert.equal(complete('3').result.progress_table, 'not updated');
    assert.equal(read().split('\n').filter((l) => /^\|\s*0?3\b/.test(l)).length, 1, read());
    const state = JSON.parse(fs.readFileSync(planning('state.json'), 'utf8'));
    assert.equal(state.phases.filter((p) => Number(p.number) === 3).length, 1, JSON.stringify(state.phases));
  });

  test('[row 31b] under default naming `phase remove 3` deletes a `3-setup` row', () => {
    write(roadmap({ checklist: BASE_LIST, rows: ['| 1. A | 1/1 | Complete | 2026-01-01 |', '| 3-setup | 0/1 | Planned | - |'] }));
    const r = runGsdTools('phase remove 3 --force', dir, NOW);
    assert.ok(r.success, r.error);
    assert.ok(!read().includes('3-setup'), read());
  });

  const GROUPED = '| Phase | Milestone | Plans Complete | Status | Completed |\n|---|---|---|---|---|';
  const OLD_ROW = '| 3. Old | v3.0 | 5/6 | Deferred | - |';
  const NEW_ROW = '| 3. C | v4.0 | 0/1 | Planned | - |';
  const grouped = () => write(`${HEAD_ONLY}\n## Progress\n\n${GROUPED}\n${OLD_ROW}\n${NEW_ROW}\n`);
  const inMilestone = () => fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n\n# State\n');

  test('[row 32] with no milestone section in ROADMAP.md, STATE.md names the milestone: the other milestone\'s row is untouched', () => {
    inMilestone();
    grouped();
    complete('3');
    assert.ok(read().includes(OLD_ROW), read());
    assert.ok(!read().includes(NEW_ROW), read());
  });

  test('[row 32b] with the milestone unknown and two rows of the phase, neither is written and a warning says so', () => {
    grouped();
    const { result } = complete('3');
    assert.equal(result.progress_table, 'not updated');
    assert.ok(read().includes(OLD_ROW) && read().includes(NEW_ROW), read());
    assert.ok(result.warnings.some((w) => /two rows/.test(w)), JSON.stringify(result.warnings));
  });

  for (const command of ['phase remove 3 --force', 'roadmap update-plan-progress 3']) {
    test(`[row 33] \`${command}\` leaves another milestone's row of the phase as written`, () => {
      inMilestone();
      grouped();
      const r = runGsdTools(command, dir, NOW);
      assert.ok(r.success, r.error);
      assert.ok(read().includes(OLD_ROW), read());
      assert.ok(!read().includes(NEW_ROW), read());
    });
  }
});

describe('phase remove renumbers a Progress row together with its phase (#6643)', () => {
  let dir;
  beforeEach(() => { dir = createTempProject(); });
  afterEach(() => { cleanup(dir); });

  const planning = (...parts) => path.join(dir, '.planning', ...parts);
  const roadmap = () => fs.readFileSync(planning('ROADMAP.md'), 'utf8');
  const section = (title, ids) => `## ${title}\n\n${ids.map((i) => `- [ ] **Phase ${i}: P${i}**`).join('\n')}\n\n`
    + ids.map((i) => `### Phase ${i}: P${i}\n**Goal**: g\n**Plans**: 1 plans\n\n`).join('');
  const project = (body, ids, rows) => {
    for (const id of ids) {
      const [int, sub] = id.split('.');
      const prefix = `${int.padStart(2, '0')}${sub ? `.${sub}` : ''}`;
      const phase = planning('phases', `${prefix}-p${id.replace('.', '-')}`);
      fs.mkdirSync(phase, { recursive: true });
      fs.writeFileSync(path.join(phase, `${prefix}-01-PLAN.md`), '# plan\n');
    }
    fs.writeFileSync(planning('ROADMAP.md'), `# Roadmap\n\n${body}## Progress\n\n`
      + '| Phase | Milestone | Plans Complete | Status | Completed |\n|---|---|---|---|---|\n'
      + `${rows.map(([p, m]) => `| ${p} | ${m} | 0/1 | Not started | - |`).join('\n')}\n`);
    fs.writeFileSync(planning('STATE.md'), '---\nmilestone: v4.0\n---\n# State\n\n**Current Phase:** 02\n**Status:** Executing\n');
  };
  const run = (command) => {
    const r = runGsdTools(command, dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };
  const seen = () => ({
    rows: roadmap().slice(roadmap().indexOf('## Progress')).split('\n').filter((l) => /^\|\s*\d/.test(l))
      .map((l) => splitTableRow(l).slice(0, 2).map((c) => c.trim()).join(' ')),
    headings: [...roadmap().matchAll(/^### Phase ([\d.]+): (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`),
    directories: fs.readdirSync(planning('phases')).sort(),
    statePhases: JSON.parse(fs.readFileSync(planning('state.json'), 'utf8')).phases.map((p) => p.number),
  });

  const IDS = ['2', '3', '4', '5', '6'];
  const ROWS = [['2. P2', 'v4.0'], ['3. P3', 'v4.0'], ['4. P4', 'v4.0'], ['5. P5', 'v5.0'], ['6. P6', 'v5.0']];
  const TWO = section('v4.0 Current (In Progress)', ['2', '3', '4']) + section('v5.0 Later (Planned)', ['5', '6']);
  const AFTER_3 = {
    rows: ['2. P2 v4.0', '3. P4 v4.0', '4. P5 v5.0', '5. P6 v5.0'],
    headings: ['2 P2', '3 P4', '4 P5', '5 P6'],
    directories: ['02-p2', '03-p4', '04-p5', '05-p6'],
    statePhases: ['2', '3', '4', '5'],
  };

  for (const [label, body, ids, rows, target, expected] of [
    ['continuous numbering across two milestones', TWO, IDS, ROWS, '3', AFTER_3],
    ['only STATE.md names the current milestone', section('Phases', IDS), IDS, ROWS, '3', AFTER_3],
    ['a future milestone\'s phase', TWO, IDS, ROWS, '5', {
      rows: ['2. P2 v4.0', '3. P3 v4.0', '4. P4 v4.0', '5. P6 v5.0'],
      headings: ['2 P2', '3 P3', '4 P4', '5 P6'],
      directories: ['02-p2', '03-p3', '04-p4', '05-p6'],
      statePhases: ['2', '3', '4', '5'],
    }],
    ['a future milestone\'s decimal phase',
      section('v4.0 Current (In Progress)', ['2', '3']) + section('v5.0 Later (Planned)', ['5', '5.1', '5.2']),
      ['2', '3', '5', '5.1', '5.2'],
      [['2. P2', 'v4.0'], ['3. P3', 'v4.0'], ['5. P5', 'v5.0'], ['5.1. P5.1', 'v5.0'], ['5.2. P5.2', 'v5.0']],
      '5.1', {
        rows: ['2. P2 v4.0', '3. P3 v4.0', '5. P5 v5.0', '5.1. P5.2 v5.0'],
        headings: ['2 P2', '3 P3', '5 P5', '5.1 P5.2'],
        directories: ['02-p2', '03-p3', '05-p5', '05.1-p5-2'],
        statePhases: ['2', '3', '5', '5.1'],
      }],
    ['an older milestone\'s row numbered like a moved phase',
      `<details>\n<summary>v3.0 Shipped</summary>\n\nArchived.\n\n</details>\n\n${section('v4.0 Current (In Progress)', ['2', '3', '4'])}`,
      ['2', '3', '4'], [['3: Old3', 'v3.0'], ['4: Old4', 'v3.0'], ...ROWS.slice(0, 3)], '3', {
        rows: ['3: Old3 v3.0', '4: Old4 v3.0', '2. P2 v4.0', '3. P4 v4.0'],
        headings: ['2 P2', '3 P4'],
        directories: ['02-p2', '03-p4'],
        statePhases: ['3', '4', '2', '3'],
      }],
    ['the same phase listed twice',
      `${section('v4.0 Current (In Progress)', ['2', '3', '4'])}## Overview\n\n${['2', '3', '4'].map((i) => `- [ ] **Phase ${i}: P${i}**`).join('\n')}\n\n`,
      ['2', '3', '4'], [...['2', '3', '4'].map((i) => [`${i}. Old${i}`, 'v3.0']), ...ROWS.slice(0, 3)], '3', {
        rows: ['2. Old2 v3.0', '3. Old3 v3.0', '4. Old4 v3.0', '2. P2 v4.0', '3. P4 v4.0'],
        headings: ['2 P2', '3 P4'],
        directories: ['02-p2', '03-p4'],
        statePhases: ['2', '3', '4', '2', '3'],
      }],
  ]) {
    test(`phase remove ${target}, ${label}: rows, headings, directories and state.json agree`, () => {
      project(body, ids, rows);
      run(`phase remove ${target} --force`);
      assert.deepEqual(seen(), expected);
      const numbered = seen().rows.map((r) => r.replace(/^(\d+(?:\.\d+)?)\D.*\s(\S+)$/, '$2 $1'));
      assert.equal(new Set(numbered).size, numbered.length, `two rows of one number in one milestone: ${numbered.join(', ')}`);
    });
  }

  const checklist = () => [...roadmap().matchAll(/^- \[.\] \*\*Phase ([\d.]+): ([^*]+)\*\*/gm)].map((m) => `${m[1]} ${m[2]}`);
  const after3 = () => {
    const { rows, headings, directories } = seen();
    return { rows, headings, checklist: checklist(), directories };
  };
  const phasesOf = (ids) => section('x', ids).slice('## x\n\n'.length);
  const current = section('v4.0 Current (In Progress)', ['2', '3', '4']);
  const later = (above, below = '') => `${current}${above}\n\n${phasesOf(['5', '6'])}${below}`;
  const rowsOf = (five, six = five) => [...ROWS.slice(0, 3), ['5. P5', five], ['6. P6', six]];
  const numbered = ['2 P2', '3 P4', '4 P5', '5 P6'];
  const expectedRows = (five, six = five) => ['2. P2 v4.0', '3. P4 v4.0', `4. P5 ${five}`, `5. P6 ${six}`];

  // Every case here also holds on next: they keep the exception below from stopping a later milestone's rows.
  for (const [label, body, five, six = five] of [
    ['a suffixed version heading', later('## v4.1b Later'), 'v4.1b'],
    ['a suffixed version in a summary', later('<details>\n<summary>v5.0-rc.1 Later</summary>', '</details>\n\n'), 'v5.0-rc.1'],
    ['a single-number version at level 3', later('### v5 Later'), 'v5'],
    ['an unversioned level 3 heading', later('### Backlog'), 'v5.0'],
    ['a bold milestone label', later('**v5.0 Later**'), 'v5.0'],
    ['a summary over several lines', later('<details>\n<summary>\nv5.0 Later\n</summary>', '</details>\n\n'), 'v5.0'],
    ['a version range heading', later('## v5.0-v6.0 Later'), 'v5.0', 'v6.0'],
    ['a Milestone cell that differs from its section', later('## v5.0 Later'), 'v5.0', 'v6.0'],
  ]) {
    test(`phase remove 3 moves a later milestone's rows under ${label}`, () => {
      project(body, IDS, rowsOf(five, six));
      run('phase remove 3 --force');
      assert.deepEqual(after3(), {
        rows: expectedRows(five, six),
        headings: numbered,
        checklist: numbered,
        directories: AFTER_3.directories,
      });
    });
  }

  // Also holds on next.
  test('phase remove 3 moves a later milestone\'s row that has no heading, entry or directory', () => {
    project(`${current}${section('v5.0 Later', ['5'])}`, ['2', '3', '4', '5'], rowsOf('v5.0'));
    run('phase remove 3 --force');
    assert.deepEqual(after3(), {
      rows: expectedRows('v5.0'),
      headings: numbered.slice(0, 3),
      checklist: numbered.slice(0, 3),
      directories: AFTER_3.directories.slice(0, 3),
    });
  });

  // The exception, which next does not have: a milestone with its own phase of the removed number keeps its rows.
  test('phase remove 3 keeps the numbers of a milestone with its own phase 3', () => {
    const rows = ['v3.0', 'v4.0'].flatMap((m) => ['2', '3', '4'].map((i) => [`${i}. ${m === 'v3.0' ? 'Old' : 'P'}${i}`, m]));
    project(current, ['2', '3', '4'], rows);
    run('phase remove 3 --force');
    assert.deepEqual(after3(), {
      rows: ['2. Old2 v3.0', '3. Old3 v3.0', '4. Old4 v3.0', '2. P2 v4.0', '3. P4 v4.0'],
      headings: ['2 P2', '3 P4'],
      checklist: ['2 P2', '3 P4'],
      directories: ['02-p2', '03-p4'],
    });
  });

  const rowsBy = (m, ids) => ids.map((i) => [`${i}. ${m === 'v4.0' ? 'P' : 'Old'}${i}`, m]);
  const shown = (m, ids) => rowsBy(m, ids).map((r) => r.join(' '));
  const headingsOf = (ids) => ids.map((i) => `### Phase ${i}: P${i}\n**Goal**: g\n**Plans**: 1 plans\n\n`).join('');

  test('phase remove 3 keeps every row of a milestone that has its own phase 3 and more phases than the current one', () => {
    project(current, ['2', '3', '4'], [...rowsBy('v3.0', ['2', '3', '4', '5', '6']), ...rowsBy('v4.0', ['2', '3', '4'])]);
    run('phase remove 3 --force');
    assert.deepEqual(seen().rows, [...shown('v3.0', ['2', '3', '4', '5', '6']), '2. P2 v4.0', '3. P4 v4.0']);
  });

  test('phase remove 3 keeps a later milestone\'s rows when each number is carried once by headings and once by entries', () => {
    const entries = ['1', '2', '3', '4', '5'].map((i) => `- [ ] **Phase ${i}: P${i}**`).join('\n');
    project(`## v4.0 Current (In Progress)\n\n${headingsOf(['2', '3', '4'])}## v5.0 Later\n\n${entries}\n\n`,
      ['2', '3', '4'], [...rowsBy('v4.0', ['2', '3', '4']), ...rowsBy('v5.0', ['1', '2', '3', '4', '5'])]);
    run('phase remove 3 --force');
    assert.deepEqual(seen().rows, ['2. P2 v4.0', '3. P4 v4.0', ...shown('v5.0', ['1', '2', '3', '4', '5'])]);
  });

  // The other milestone's rows stay although its headings carry the numbers too. next deletes only the other
  // milestone's row of the removed number and leaves the current milestone's.
  test('phase remove 3 keeps the rows of a milestone with its own phase 3 when both milestones have headings', () => {
    const older = `## v3.0 Shipped\n\n- [x] **Phase 3: Old3**\n- [x] **Phase 4: Old4**\n\n${['3', '4'].map((i) => `### Phase ${i}: Old${i}\n**Goal**: g\n\n`).join('')}`;
    project(`${current}${older}`, ['2', '3', '4'], [...rowsBy('v3.0', ['3', '4']), ...ROWS.slice(0, 3)]);
    run('phase remove 3 --force');
    assert.deepEqual(after3(), {
      rows: ['3. Old3 v3.0', '4. Old4 v3.0', '2. P2 v4.0', '3. P4 v4.0'],
      headings: ['2 P2', '3 P4', '3 Old3', '3 Old4'],
      checklist: ['2 P2', '3 P4', '3 Old4'],
      directories: ['02-p2', '03-p4'],
    });
  });

  const UNCHANGED = /^Progress table: more than one row has phase \S+ and it is not known .*so no row was deleted or renumbered; remove that row by hand/;
  const RENUMBER_BY_HAND = 'remove that row by hand and renumber the later ones';

  test('phase remove 5 deletes and renumbers no Progress row when two other milestones have a row 5', () => {
    const rows = [...rowsBy('v3.0', ['1', '2', '3', '4', '5', '6']), ...rowsBy('v4.0', ['2', '3', '4']), ...rowsBy('v5.0', ['5', '6'])];
    project(`${current}${section('v5.0 Later', ['5', '6'])}`, ['2', '3', '4', '5', '6'], rows);
    const result = run('phase remove 5 --force');
    assert.deepEqual(seen().rows, rows.map((r) => r.join(' ')));
    assert.ok(result.warnings.some((w) => UNCHANGED.test(w) && w.endsWith(RENUMBER_BY_HAND)), JSON.stringify(result.warnings));
  });

  test('phase remove 3 deletes and renumbers no Progress row when no milestone is known and two rows have number 3', () => {
    const ids = ['2', '3', '4'];
    const rows = [...rowsBy('v3.0', ids), ...rowsBy('v4.0', ids)];
    project(section('Phases', ids), ids, rows);
    fs.writeFileSync(planning('STATE.md'), '---\nstatus: x\n---\n# State\n\n**Current Phase:** 02\n**Status:** Executing\n');
    const result = run('phase remove 3 --force');
    assert.deepEqual(seen().rows, rows.map((r) => r.join(' ')));
    assert.ok(result.warnings.some((w) => UNCHANGED.test(w) && w.endsWith(RENUMBER_BY_HAND)), JSON.stringify(result.warnings));
  });

  test('phase remove 3-02 under milestone-prefixed ids asks for no renumbering when two rows match', () => {
    const ids = ['3-01', '3-02', '3-03'];
    const rows = [...rowsBy('v3.0', ids), ...rowsBy('v4.0', ['3-02'])];
    project(section('Phases', ids), ids.map((i) => `0${i}`), rows);
    fs.writeFileSync(planning('config.json'), JSON.stringify({ phase_id_convention: 'milestone-prefixed' }));
    fs.writeFileSync(planning('STATE.md'), '---\nstatus: x\n---\n# State\n\n**Current Phase:** 02\n**Status:** Executing\n');
    const result = run('phase remove 3-02 --force');
    assert.deepEqual(seen().rows, rows.map((r) => r.join(' ')));
    assert.ok(result.warnings.some((w) => UNCHANGED.test(w) && w.endsWith('remove that row by hand')), JSON.stringify(result.warnings));
  });

  test('update-plan-progress warns when the only row of the phase names another milestone', () => {
    project(section('v4.0 Current (In Progress)', ['2', '3']), ['2', '3'], [['3. Old', 'v3.0']]);
    const result = run('roadmap update-plan-progress 3');
    assert.ok(roadmap().includes('| 3. Old | v3.0 | 0/1 | Not started | - |'), roadmap());
    assert.ok(result.warnings.some((w) => /was not updated: its Milestone cell names another milestone/.test(w)), JSON.stringify(result.warnings));
  });
});

// #6643: a line of inline code such as ```npm test``` is not a code fence, and an unclosed fence does not stop a write
// to a table that has no Progress heading.
describe('#6643 inline code and unclosed fences do not hide the Progress table', () => {
  const INLINE = '```npm test``` runs the suite.\n\n';
  const COMMENT = '<!-- edited by hand -->\n\n';
  const DETAILS = '- [x] **Phase 1: A**\n- [ ] **Phase 3: C**\n\n### Phase 3: C\n**Goal**: c\n**Plans**: 1 plans\n\n';
  const LAYOUTS = {
    flat: { heading: '## Phases', milestone: '' },
    milestone: { heading: '## v4.0 Current (In Progress)', milestone: 'v4.0' },
  };

  let dir;
  const planning = (...p) => path.join(dir, '.planning', ...p);

  const table = ({ milestone }) => {
    const cell = milestone ? ` ${milestone} |` : '';
    return `| Phase |${milestone ? ' Milestone |' : ''} Plans Complete | Status | Completed |\n|---|${milestone ? '---|' : ''}---|---|---|\n`
      + `| 1. A |${cell} 1/1 | Complete | 2026-01-01 |\n| 3. C |${cell} 0/1 | Planned | - |\n`;
  };

  function project(layout, { before = '', tableHeading = '## Progress' } = {}) {
    const { heading, milestone } = LAYOUTS[layout];
    fs.writeFileSync(planning('ROADMAP.md'), `# Roadmap\n\n${heading}\n\n${DETAILS}${before}${tableHeading}\n\n${table(LAYOUTS[layout])}`);
    fs.writeFileSync(planning('STATE.md'), `---\n${milestone ? `milestone: ${milestone}\n` : ''}status: executing\n---\n# State\n\n**Current Phase:** 03\n**Status:** Executing\n`);
  }

  const run = (args) => {
    const r = runGsdTools(args, dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };
  const rows = () => splitLines(fs.readFileSync(planning('ROADMAP.md'), 'utf8')).filter((l) => /^\| \d/.test(l))
    .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  const phaseCells = () => rows().map((r) => r[0]);
  const statusOfPhase3 = () => rows().find((r) => r[0] === '3. C').at(-2);

  beforeEach(() => {
    dir = createTempProject('gsd-6643-fence-');
    fs.mkdirSync(planning('phases', '03-c'), { recursive: true });
    for (const [name, text] of [['03-01-PLAN.md', '# P\n'], ['03-01-SUMMARY.md', '# S\n'], ['03-VERIFICATION.md', '---\nstatus: passed\n---\n# V\n']]) {
      fs.writeFileSync(planning('phases', '03-c', name), text);
    }
  });
  afterEach(() => cleanup(dir));

  for (const layout of Object.keys(LAYOUTS)) {
    const before = COMMENT + INLINE;

    test(`${layout}: inline code above ## Progress: complete marks the row Complete`, () => {
      project(layout, { before });
      run('phase complete 3');
      assert.equal(statusOfPhase3(), 'Complete');
    });

    test(`${layout}: inline code above ## Progress: insert adds the row and says updated`, () => {
      project(layout, { before });
      assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
      assert.deepEqual(phaseCells(), ['1. A', '3. C', '3.1. Gate']);
    });

    test(`${layout}: inline code above ## Progress: remove deletes the row`, () => {
      project(layout, { before });
      run('phase remove 3 --force');
      assert.deepEqual(phaseCells(), ['1. A']);
    });
  }

  // A fence delimiter inside a comment opens and closes nothing, so it cannot pair with the fence that follows it.
  const FENCE = '```sh\nnpm test\n```\n\n';
  const COMMENTS = [
    ['a comment holding a fence whose closer ends the comment', '<!--\n```md\nold notes\n``` -->\n\n'],
    ['a comment holding a lone fence line', '<!--\nremoved:\n```\n-->\n\n'],
    ['a comment that is never closed', '<!-- never closed\n\n'],
    ['a second comment that is never closed', '<!-- a\n--> <!-- b\n\n'],
  ];
  const WRITES = [
    ['complete marks the row Complete', () => {
      run('phase complete 3');
      assert.equal(statusOfPhase3(), 'Complete');
    }],
    ['insert adds the row and says updated', () => {
      assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
      assert.deepEqual(phaseCells(), ['1. A', '3. C', '3.1. Gate']);
    }],
    ['remove deletes the row', () => {
      run('phase remove 3 --force');
      assert.deepEqual(phaseCells(), ['1. A']);
    }],
  ];
  for (const [label, comment] of COMMENTS) {
    for (const layout of Object.keys(LAYOUTS)) {
      for (const [outcome, check] of WRITES) {
        test(`${layout}: ${label}, then a closed fence, above ## Progress: ${outcome}`, () => {
          project(layout, { before: comment + FENCE });
          check();
        });
      }
    }
  }

  for (const layout of Object.keys(LAYOUTS)) {
    for (const command of ['phase complete 3', 'phase insert 3 Gate']) {
      test(`${layout}: ${command} leaves a closed example table below a comment that is never closed alone`, () => {
        const before = `<!-- never closed\n\n\`\`\`md\n${table(LAYOUTS[layout])}\`\`\`\n\n`;
        project(layout, { before, tableHeading: '### Table' });
        run(command);
        const after = fs.readFileSync(planning('ROADMAP.md'), 'utf8');
        assert.ok(after.includes(before), after);
      });
    }
  }

  for (const [label, before] of [
    ['a line of inline code', INLINE],
    ['an unclosed fence', '```md\nexample\n\n'],
    ['an unclosed fence over an unclosed comment', '```sh\nnpm test\n<!-- todo\n\n'],
  ]) {
    test(`${label} above a table without a Progress heading: complete writes it`, () => {
      project('flat', { before, tableHeading: '### Table' });
      run('phase complete 3');
      assert.equal(statusOfPhase3(), 'Complete');
    });

    test(`${label} above a table without a Progress heading: insert writes it`, () => {
      project('flat', { before, tableHeading: '### Table' });
      assert.equal(run('phase insert 3 Gate').progress_table, 'updated');
      assert.deepEqual(phaseCells(), ['1. A', '3. C', '3.1. Gate']);
    });
  }
});

// #7521: the delete guard counted only the summaries that pair with plans, so a summary with a
// root-style name inside plans/ did not stop `phase remove` from deleting the folder.
describe('phase remove: summary files stop the delete (#7521)', () => {
  const REFUSAL = (n) => `Phase 2 has ${n} executed plan(s). Use --force to remove anyway.`;
  let tmpDir;
  let phaseDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n### Phase 1: Alpha\n**Goal:** a\n### Phase 2: Beta\n**Goal:** b\n'
    );
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n\nPhase: 1 of 2\n');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-alpha'), { recursive: true });
    phaseDir = path.join(tmpDir, '.planning', 'phases', '02-beta');
    fs.mkdirSync(phaseDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function write(rel, body = 'done\n') {
    const file = path.join(phaseDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }

  /** Every entry under .planning, with the bytes of each file. */
  function snapshot(dir = path.join(tmpDir, '.planning'), prefix = '') {
    return fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((entry) => (entry.isDirectory()
        ? [[`${prefix}${entry.name}/`, ''], ...snapshot(path.join(dir, entry.name), `${prefix}${entry.name}/`)]
        : [[`${prefix}${entry.name}`, fs.readFileSync(path.join(dir, entry.name), 'base64')]]));
  }

  function assertRefused(run) {
    const before = snapshot();
    const result = run();
    assert.ok(!result.success, `should refuse, got: ${result.output}`);
    assert.deepStrictEqual(snapshot(), before, 'a refusal must write nothing');
    return result.error.trim();
  }

  function assertRemoved(result) {
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).directory_deleted, '02-beta');
    assert.ok(!fs.existsSync(phaseDir), 'phase folder should be gone');
  }

  for (const rel of ['plans/02-01-SUMMARY.md', 'plans/SUMMARY.md', 'plans/02-SUMMARY.md']) {
    test(`refuses on ${rel} and deletes it with --force`, () => {
      write(rel);
      const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
      assert.ok(error.includes(REFUSAL(1)), error);
      assert.ok(error.includes(`"${rel}"`), `the refusal names the file: ${error}`);
      assertRemoved(runGsdTools('phase remove 2 --force', tmpDir));
    });
  }

  for (const [label, rel] of [['a root summary', '02-01-SUMMARY.md'], ['plans/SUMMARY-01-x.md', 'plans/SUMMARY-01-x.md']]) {
    test(`keeps today's sentence for ${label}`, () => {
      write('02-01-PLAN.md', '# Plan\n');
      write(rel);
      const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
      assert.ok(error.endsWith(REFUSAL(1)), error);
    });
  }

  test('counts each summary file once and names only the uncounted ones', () => {
    write('02-01-SUMMARY.md');
    write('plans/02-02-SUMMARY.md');
    const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
    assert.ok(error.includes(REFUSAL(2)), error);
    assert.ok(error.includes('"plans/02-02-SUMMARY.md"'), error);
    assert.ok(!error.includes('"02-01-SUMMARY.md"'), error);
  });

  test('removes a phase that has plans but no summary', () => {
    write('02-01-PLAN.md', '# Plan\n');
    write('plans/PLAN-02-x.md', '# Plan\n');
    assertRemoved(runGsdTools('phase remove 2', tmpDir));
  });

  test('is not stopped by files that are not summaries', () => {
    write('plans/SUMMARIZE.txt');
    write('plans/SUMMARY.txt');
    write('plans/notes.md', 'SUMMARY\n');
    assertRemoved(runGsdTools('phase remove 2', tmpDir));
  });

  test('leaves the scanPhasePlans counts unchanged', () => {
    write('02-01-PLAN.md', '# Plan\n');
    write('plans/02-01-SUMMARY.md');
    write('plans/SUMMARY.md');
    const scan = scanPhasePlans(phaseDir);
    assert.strictEqual(scan.planCount, 1);
    assert.strictEqual(scan.summaryCount, 0);
    assert.deepStrictEqual(scan.summaryFiles, []);
  });

  for (const rel of ['02-01-summary-page-PLAN.md', 'plans/PLAN-01-summary-page.md']) {
    test(`removes a phase whose plan ${rel} has "summary" in its slug`, () => {
      write(rel, '# Plan\n');
      assertRemoved(runGsdTools('phase remove 2', tmpDir));
    });
  }

  for (const rel of ['plans/PLAN-01-SUMMARY.md', '02-01-SUMMARY-notes.md', 'summary.md']) {
    test(`refuses on ${rel} and deletes it with --force`, () => {
      write(rel, '# Text\n');
      const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
      assert.ok(error.includes(REFUSAL(1)), error);
      assertRemoved(runGsdTools('phase remove 2 --force', tmpDir));
    });
  }

  for (const count of [4, 5, 6]) {
    test(`names at most 5 files (${count} found)`, () => {
      for (let i = 1; i <= count; i++) write(`plans/SUMMARY-note${i}.md`);
      const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
      assert.ok(error.includes(REFUSAL(count)), error);
      assert.strictEqual(error.match(/"plans\/SUMMARY-note\d\.md"/g).length, Math.min(count, 5), error);
      assert.strictEqual(error.includes(' and 1 more.'), count === 6, error);
    });
  }

  const PHASES = '.planning/phases';
  const BETA = `${PHASES}/02-beta`;

  /** Run with and without --force; both must refuse with the same text and write nothing. */
  function assertRefusedEvenForced(args, options) {
    const messages = [[], ['--force']].map((force) => {
      const before = snapshot();
      const result = runTools([...args, ...force], tmpDir, options);
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.deepStrictEqual(snapshot(), before, 'a refusal must write nothing');
      return result.stderr.trim();
    });
    assert.strictEqual(messages[1], messages[0]);
    assert.ok(!messages[0].includes('--force'), `must not offer --force: ${messages[0]}`);
    return messages[0];
  }

  // The listing failure is injected: chmod binds neither root nor Windows.
  for (const code of ['EACCES', 'EPERM', 'EIO', 'EBUSY', 'ELOOP']) {
    for (const [label, rel] of [['the phase folder', BETA], ['plans/', `${BETA}/plans`], ['.planning/phases', PHASES]]) {
      test(`refuses with and without --force when ${label} cannot be listed (${code})`, () => {
        write('plans/notes.md');
        const preload = writeMethodFailurePreload(tmpDir, 'readdirSync', path.join(...rel.split('/')), code);
        const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
        assert.ok(error.includes(`"${rel}" could not be listed (${code})`), error);
        assert.ok(error.includes('Restore access to it, then retry.'), error);
      });
    }
  }

  // A forced delete fails half way on such a folder, wherever it is under the phase.
  for (const rel of [`${BETA}/research`, `${BETA}/research/deep`, `${BETA}/plans/drafts`]) {
    test(`refuses with and without --force when ${rel} cannot be listed`, () => {
      write(`${rel.slice(BETA.length + 1)}/notes.md`);
      const preload = writeMethodFailurePreload(tmpDir, 'readdirSync', path.join(...rel.split('/')), 'EACCES');
      const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
      assert.ok(error.includes(`"${rel}" could not be listed (EACCES)`), error);
      assert.ok(error.includes('Restore access to it, then retry.'), error);
    });
  }

  test('a folder that vanishes while the phase folder is walked does not stop the removal', () => {
    write('research/notes.md');
    const vanished = path.join('.planning', 'phases', '02-beta', 'research');
    const preload = writeMethodFailurePreload(tmpDir, 'readdirSync', vanished, 'ENOENT');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.ok(!fs.existsSync(phaseDir));
  });

  // Everything the removal later writes, renames or deletes is asked about before the first delete.
  // The denial is injected: mode bits bind neither root nor Windows.
  for (const [label, method, rel, verb] of [
    ['a nested folder cannot be changed', 'accessSync', `${BETA}/research/deep`, 'changed'],
    ['the phase folder cannot be changed', 'accessSync', BETA, 'changed'],
    ['plans/ cannot be changed', 'accessSync', `${BETA}/plans`, 'changed'],
    ['.planning/phases cannot be changed', 'accessSync', PHASES, 'changed'],
    ['.planning cannot be changed', 'accessSync', '.planning', 'changed'],
    ['a later phase folder cannot be changed', 'accessSync', `${PHASES}/03-gamma`, 'changed'],
    ['a later phase folder cannot be listed', 'readdirSync', `${PHASES}/03-gamma`, 'listed'],
    ['ROADMAP.md cannot be read', 'accessSync', '.planning/ROADMAP.md', 'read'],
    ['STATE.md cannot be read', 'accessSync', '.planning/STATE.md', 'read'],
  ]) {
    test(`refuses with and without --force when ${label}`, () => {
      write('research/deep/notes.md');
      write('plans/notes.md');
      const later = path.join(tmpDir, '.planning', 'phases', '03-gamma');
      fs.mkdirSync(later);
      fs.writeFileSync(path.join(later, '03-01-PLAN.md'), '# Plan\n');
      const preload = writeMethodFailurePreload(tmpDir, method, path.join(...rel.split('/')), 'EACCES');
      const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
      const said = verb === 'listed' ? 'could not be listed' : `cannot be ${verb}`;
      assert.ok(error.includes(`"${rel}" ${said} (EACCES)`), error);
      assert.ok(error.includes('Restore access to it, then retry.'), error);
    });
  }

  test('an empty folder that cannot be changed does not stop the removal', () => {
    fs.mkdirSync(path.join(phaseDir, 'empty'));
    const empty = path.join('.planning', 'phases', '02-beta', 'empty');
    const preload = writeMethodFailurePreload(tmpDir, 'accessSync', empty, 'EACCES');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.ok(!fs.existsSync(phaseDir));
  });

  test('refuses with and without --force when .planning/phases is a file', () => {
    const phases = path.join(tmpDir, '.planning', 'phases');
    cleanup(phases);
    fs.writeFileSync(phases, 'not a directory\n');
    const error = assertRefusedEvenForced(['phase', 'remove', '2']);
    assert.ok(error.includes(`"${PHASES}" could not be listed (ENOTDIR)`), error);
  });

  test('a missing .planning/phases does not stop the removal', () => {
    cleanup(path.join(tmpDir, '.planning', 'phases'));
    const result = runGsdTools('phase remove 2', tmpDir);
    assert.ok(result.success, result.error);
    assert.strictEqual(JSON.parse(result.output).directory_deleted, null);
  });

  test('refuses when plans is a file, offers --force, and --force removes', () => {
    write('plans', 'not a directory\n');
    const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
    assert.ok(error.includes(`"${BETA}/plans" is not a folder`), error);
    assert.ok(error.includes('use --force'), error);
    assertRemoved(runGsdTools('phase remove 2 --force', tmpDir));
  });

  const ASIDE = '.planning/.removing-02-beta';
  const FINISHED = '.removed-02-beta-';
  const native = (rel) => path.join(...rel.split('/'));
  const finished = () => fs.readdirSync(path.join(tmpDir, '.planning'))
    .filter((name) => name.startsWith(FINISHED)).map((name) => `.planning/${name}`);

  /** A preload with virtual time, so a lock's wait budget passes without waiting. */
  function fakeClock() {
    const preload = path.join(tmpDir, 'fake-clock-preload.cjs');
    const clock = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'clock.cjs');
    fs.writeFileSync(preload, [
      `const { realClock } = require(${JSON.stringify(clock)});`,
      'let now = Date.now();',
      'realClock.now = () => now;',
      'realClock.sleep = (ms) => { now += ms; };',
      '',
    ].join('\n'));
    return preload;
  }

  /** A preload in which the named fs methods throw `code` wherever `when`, an expression over the first two arguments, holds. */
  function failWhen(methods, when, code = 'EACCES') {
    const preload = path.join(tmpDir, 'fail-when-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      `for (const method of ${JSON.stringify(methods)}) {`,
      '  const real = fs[method];',
      '  fs[method] = function (a, b, ...rest) {',
      `    if (typeof a === 'string' && (${when})) throw Object.assign(new Error('${code}: simulated failure'), { code: '${code}' });`,
      '    return real.call(fs, a, b, ...rest);',
      '  };',
      '}',
      '',
    ].join('\n'));
    return preload;
  }

  /** Every way of writing `rel`: a temporary file renamed onto it, or the file opened in place. */
  const failWritesTo = (rel) => failWhen(
    ['renameSync', 'writeFileSync', 'openSync'],
    `(method === 'renameSync' ? String(b) : a).endsWith(${JSON.stringify(native(rel))}) && (method !== 'openSync' || b !== 'r')`,
  );

  function addLaterPhases(...dirs) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n${[1, 2, ...dirs.map((_, i) => i + 3)].map((n) => `### Phase ${n}: N${n}\n**Goal:** g\n`).join('')}`);
    for (const dir of dirs) {
      const folder = path.join(tmpDir, '.planning', 'phases', dir);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, `${dir.slice(0, 2)}-01-PLAN.md`), '# Plan\n');
    }
  }

  test('a phase folder that cannot be renamed aside stops the removal with nothing changed', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma');
    const preload = failWhen(['renameSync'], `a.endsWith(${JSON.stringify(native(BETA))})`);
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
    assert.ok(error.includes(`"${BETA}" could not be renamed (EACCES). Nothing was changed.`), error);
  });

  test('the folder is set aside beside its siblings when .planning will not take it', () => {
    write('02-01-PLAN.md', '# Plan\n');
    const preload = failWhen(['renameSync'], `String(b).endsWith(${JSON.stringify(native(ASIDE))})`, 'EXDEV');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning', 'phases')), ['01-alpha']);
  });

  test('a delete that fails leaves the phase removed and names the leftover', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma');
    const preload = failWhen(['rmSync'], `a.includes('${FINISHED}')`, 'EPERM');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.strictEqual(out.directory_deleted, '02-beta');
    const [left] = finished();
    assert.deepStrictEqual(out.directory_left_behind, { path: left, code: 'EPERM', git_ignored: false });
    assert.ok(result.stderr.includes('git does not ignore that folder'), result.stderr);
    assert.ok(result.stderr.includes(`"${left}" could not be deleted (EPERM). Delete it by hand.`), result.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ...left.split('/'), '02-01-PLAN.md')));
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning', 'phases')).sort(), ['01-alpha', '02-gamma']);
  });

  for (const [label, gitignore, ignored] of [
    ['git does not offer the leftover for a commit', '', true],
    ['a .gitignore that takes .planning back is reported', '!.planning/**\n', false],
  ]) {
    test(label, () => {
      write('02-01-PLAN.md', '# Plan\n');
      gitOrThrow(['init'], { cwd: tmpDir });
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), gitignore);
      const preload = failWhen(['rmSync'], `a.includes('${FINISHED}')`, 'EPERM');
      const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
      assert.strictEqual(result.exitCode, 0, result.stderr);
      assert.strictEqual(JSON.parse(result.stdout).directory_left_behind.git_ignored, ignored);
      assert.strictEqual(result.stderr.includes('git does not ignore'), !ignored, result.stderr);
      gitOrThrow(['add', '.planning'], { cwd: tmpDir });
      const staged = splitLines(gitOrThrow(['ls-files', '--cached'], { cwd: tmpDir }));
      assert.ok(staged.includes('.planning/ROADMAP.md'), staged.join('\n'));
      assert.strictEqual(staged.some((file) => file.startsWith(finished()[0])), !ignored, staged.join('\n'));
    });
  }

  test('a finished leftover disturbs neither numbering nor a second removal', () => {
    const old = path.join(tmpDir, '.planning', '.removed-02-beta-00000000');
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, '02-09-SUMMARY.md'), 'old\n');
    write('02-01-PLAN.md', '# Plan\n');
    const result = runGsdTools('phase remove 2', tmpDir);
    assertRemoved(result);
    assert.strictEqual(JSON.parse(result.output).directory_left_behind, undefined);
    assert.deepStrictEqual(fs.readdirSync(old), ['02-09-SUMMARY.md']);
    const added = runGsdTools('phase add Delta', tmpDir);
    assert.ok(added.success, added.error);
    assert.strictEqual(JSON.parse(added.output).phase_number, 2);
  });

  for (const rel of [ASIDE, `${PHASES}/.removing-02-beta`, '.planning/.removing-ROADMAP.md']) {
    test(`refuses with and without --force while ${rel} is there`, () => {
      write('02-01-PLAN.md', '# Plan\n');
      const marker = path.join(tmpDir, ...rel.split('/'));
      if (rel.endsWith('.md')) fs.writeFileSync(marker, '# Roadmap\n');
      else fs.mkdirSync(marker);
      const error = assertRefusedEvenForced(['phase', 'remove', '2']);
      assert.ok(error.includes(`"${rel}"`), error);
      assert.ok(error.includes('did not finish'), error);
      assert.ok(error.includes('may already carry new numbers'), error);
    });
  }

  test('a busy STATE.md lock refuses before anything is renamed', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    const lock = path.join(tmpDir, '.planning', 'STATE.md.lock');
    fs.writeFileSync(lock, String(process.pid));
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload: fakeClock() });
    assert.ok(error.includes('".planning/STATE.md.lock" is held by another process. Nothing was changed.'), error);
    fs.unlinkSync(lock);
    assertRetryRemovesBeta();
  });

  test('a removal that cannot be marked finished is still complete', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    const preload = failWhen(['renameSync'], `String(b).includes('${FINISHED}')`, 'EPERM');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.strictEqual(JSON.parse(result.stdout).directory_left_behind, undefined);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning')).filter((name) => name.startsWith('.remov')), []);
  });

  /** Ends the process, as a kill does, right after its `step`th change under .planning. */
  function dieAfter(step) {
    const preload = path.join(tmpDir, 'die-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'let changes = 0;',
      "for (const method of ['renameSync', 'mkdirSync', 'writeFileSync', 'unlinkSync']) {",
      '  const real = fs[method];',
      '  fs[method] = function (a, b, ...rest) {',
      "    const target = String(method === 'renameSync' ? b : a);",
      '    const result = real.call(fs, a, b, ...rest);',
      // Locks, their stale names and temporary files are not changes to the planning tree.
      "    if (typeof a === 'string' && target.includes('.planning') && !/\\.lock|\\.tmp/.test(target)",
      `      && ++changes === ${step}) process.reallyExit(137);`,
      '    return result;',
      '  };',
      '}',
      '',
    ].join('\n'));
    return preload;
  }

  for (const [label, hasFolder] of [['with a folder', true], ['that has no folder', false]]) {
    test(`a kill after any change never lets the same command remove another phase (a phase ${label})`, () => {
      const planning = path.join(tmpDir, '.planning');
      const pristine = path.join(tmpDir, 'pristine');
      if (hasFolder) write('02-01-PLAN.md', 'beta\n');
      else cleanup(phaseDir);
      addLaterPhases('03-gamma', '04-delta');
      fs.cpSync(planning, pristine, { recursive: true });
      const later = () => snapshot().filter(([name]) => /^phases\/.*0[234]-01-PLAN\.md$/.test(name)).length;
      const all = later();
      let step = 0;
      let exitCode;
      do {
        step += 1;
        cleanup(planning);
        fs.cpSync(pristine, planning, { recursive: true });
        ({ exitCode } = runTools(['phase', 'remove', '2'], tmpDir, { preload: dieAfter(step) }));
        if (exitCode === 0) break;
        // A killed process leaves its lock files; the next run takes them over.
        const tree = () => snapshot().filter(([name]) => !name.endsWith('.lock'));
        const killed = tree();
        const unfinished = killed.some(([name]) => /(^|\/)\.removing-/.test(name));
        // With no unfinished name, a renumbered tree is a finished removal: the next run is a new request.
        const complete = !unfinished && !killed.some(([name]) => name.startsWith('phases/04-delta/'));
        if (complete) continue;
        const again = runGsdTools('phase remove 2', tmpDir);
        if (unfinished) {
          assert.ok(!again.success, `step ${step}: ${again.output}`);
          assert.deepStrictEqual(tree(), killed, `step ${step}`);
        } else {
          assert.ok(again.success, `step ${step}: ${again.error}`);
          assert.strictEqual(later(), all - (hasFolder ? 1 : 0), `step ${step}`);
        }
      } while (step < 40);
      assert.strictEqual(exitCode, 0, 'the command finishes once no step is cut');
      assert.ok(step > 4, `only ${step} steps were cut`);
    });
  }

  test('ROADMAP.md is restored without a write that could truncate it', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    const preload = path.join(tmpDir, 'full-disk-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const { renameSync, writeFileSync } = fs;',
      'fs.renameSync = function (a, b) {',
      `  if (String(b).endsWith(${JSON.stringify(native('.planning/STATE.md'))})) throw Object.assign(new Error('EIO'), { code: 'EIO' });`,
      '  return renameSync.call(fs, a, b);',
      '};',
      'fs.writeFileSync = function (a, data, options) {',
      `  if (typeof a === 'string' && a.endsWith(${JSON.stringify(native('.planning/ROADMAP.md'))})) {`,
      "    fs.truncateSync(a);",
      "    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });",
      '  }',
      '  return writeFileSync.call(fs, a, data, options);',
      '};',
      '',
    ].join('\n'));
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
    assert.ok(error.includes('Nothing was changed.'), error);
  });

  test('a ROADMAP.md another writer changed is left alone', () => {
    write('02-01-PLAN.md', '# Plan\n');
    const preload = path.join(tmpDir, 'other-writer-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      `  if (String(b).endsWith(${JSON.stringify(native('.planning/ROADMAP.md'))})) {`,
      "    fs.writeFileSync(b, 'theirs\\n');",
      // A reader holding the target: the write gives up without a direct fallback.
      "    throw Object.assign(new Error('EPERM'), { code: 'EPERM' });",
      '  }',
      '  return real.call(fs, a, b);',
      '};',
      '',
    ].join('\n'));
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.strictEqual(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8'), 'theirs\n');
    assert.ok(result.stderr.includes('".planning/ROADMAP.md" was not restored'), result.stderr);
  });

  test('a rename that took effect and then failed is taken back too', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    const preload = path.join(tmpDir, 'late-error-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      '  real.call(fs, a, b);',
      `  if (a.endsWith(${JSON.stringify(native(`${PHASES}/04-delta`))})) throw Object.assign(new Error('EIO'), { code: 'EIO' });`,
      '};',
      '',
    ].join('\n'));
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
    assert.ok(error.includes('Nothing was changed.'), error);
  });

  test('a first write that fails puts the folder back', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma');
    const preload = failWhen(['renameSync'], `a.endsWith(${JSON.stringify(native(`${PHASES}/03-gamma`))})`, 'EIO');
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload });
    assert.ok(error.includes('Failed to renumber phase directories after removing phase 2'), error);
    assert.ok(error.includes('Nothing was changed.'), error);
  });

  test('a ROADMAP.md that cannot be written puts the folder back', () => {
    write('02-01-PLAN.md', '# Plan\n');
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload: failWritesTo('.planning/ROADMAP.md') });
    assert.ok(error.includes('Nothing was changed.'), error);
  });

  /** The same command, run again with nothing in its way, removes Beta and renumbers the two after it. */
  function assertRetryRemovesBeta() {
    const retry = runGsdTools('phase remove 2', tmpDir);
    assertRemoved(retry);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning', 'phases')).sort(), ['01-alpha', '02-gamma', '03-delta']);
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '02-gamma', '02-01-PLAN.md')));
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '03-delta', '03-01-PLAN.md')));
  }

  const failRenameOf = (rel) => failWhen(['renameSync'], `a.endsWith(${JSON.stringify(native(rel))})`, 'EIO');

  for (const [label, preloadFor] of [
    ['a second renumbering fails after the first', () => failRenameOf(`${PHASES}/04-delta`)],
    ['ROADMAP.md cannot be written after the renumbering', () => failWritesTo('.planning/ROADMAP.md')],
    ['STATE.md cannot be written after ROADMAP.md was', () => failWritesTo('.planning/STATE.md')],
  ]) {
    test(`everything is as before, and a retry removes the right phase, when ${label}`, () => {
      write('02-01-PLAN.md', '# Plan\n');
      addLaterPhases('03-gamma', '04-delta');
      const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload: preloadFor() });
      assert.ok(error.includes('Nothing was changed.'), error);
      assertRetryRemovesBeta();
    });
  }

  test('an undo that fails names what is where and says not to run the command again', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    // The second renumbering fails, then so does the rename that would take the first one back.
    const preload = failWhen(['renameSync'], [`${PHASES}/04-delta`, `${PHASES}/02-gamma`]
      .map((rel) => `a.endsWith(${JSON.stringify(native(rel))})`).join(' || '), 'EIO');
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(!result.stderr.includes('Nothing was changed.'), result.stderr);
    assert.ok(result.stderr.includes(`"${PHASES}/02-gamma" is still renamed from "${PHASES}/03-gamma"`), result.stderr);
    assert.ok(result.stderr.includes(`folder is at "${ASIDE}"`), result.stderr);
    assert.ok(result.stderr.includes('Do not run this command again'), result.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ...ASIDE.split('/'), '02-01-PLAN.md')));
  });

  test('a planning lock that stays busy refuses with nothing changed, and the freed command removes the right phase', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma', '04-delta');
    const lock = path.join(tmpDir, '.planning', '.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    const error = assertRefusedEvenForced(['phase', 'remove', '2'], { preload: fakeClock() });
    assert.ok(error.includes('".planning/.lock" is held by another process. Nothing was changed.'), error);
    fs.unlinkSync(lock);
    assertRetryRemovesBeta();
  });

  test('a summary written after the check stops the delete', () => {
    write('02-01-PLAN.md', '# Plan\n');
    const preload = path.join(tmpDir, 'late-summary-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      '  real.call(fs, a, b);',
      `  if (String(b).endsWith(${JSON.stringify(native(ASIDE))})) fs.writeFileSync(path.join(b, '02-01-SUMMARY.md'), 'late\\n');`,
      '};',
      '',
    ].join('\n'));
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    const [left] = finished();
    assert.deepStrictEqual(JSON.parse(result.stdout).directory_left_behind,
      { path: left, reason: 'summary_written_after_check', git_ignored: false });
    assert.ok(result.stderr.includes('a summary was written into it after the check'), result.stderr);
    assert.ok(fs.existsSync(path.join(tmpDir, ...left.split('/'), '02-01-SUMMARY.md')));
  });

  test('a late summary is not hidden from git', () => {
    write('02-01-PLAN.md', '# Plan\n');
    gitOrThrow(['init'], { cwd: tmpDir });
    const preload = path.join(tmpDir, 'late-summary-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      '  real.call(fs, a, b);',
      `  if (String(b).endsWith(${JSON.stringify(native(ASIDE))})) fs.writeFileSync(path.join(b, '02-01-SUMMARY.md'), 'late\\n');`,
      '};',
      '',
    ].join('\n'));
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    gitOrThrow(['add', '.planning'], { cwd: tmpDir });
    const staged = splitLines(gitOrThrow(['ls-files', '--cached'], { cwd: tmpDir }));
    assert.ok(staged.includes(`${finished()[0]}/02-01-SUMMARY.md`), staged.join('\n'));
  });

  test('a line break writes no exclude pattern', () => {
    gitOrThrow(['init'], { cwd: tmpDir });
    const { excludeFromGit } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
    const exclude = path.join(tmpDir, '.git', 'info', 'exclude');
    const read = () => (fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '');
    const before = read();
    for (const name of ['a\nkept', 'a\rkept']) assert.strictEqual(excludeFromGit(tmpDir, name), false);
    assert.strictEqual(read(), before);
    assert.strictEqual(excludeFromGit(tmpDir, 'leftover'), true);
    assert.strictEqual(excludeFromGit(tmpDir, 'leftover'), true);
    assert.strictEqual(splitLines(read()).filter((line) => line === '/leftover').length, 1);
  });

  const bracketLater = () => {
    // The legacy `02-beta` every test here starts with is refused before anything a bracket test is about.
    cleanup(phaseDir);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ project_code: 'CK', phase_id_convention: 'bracket' }));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n\n# State\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## [CK.02] v2.0 — Current\n\n### [CK.02] 01: One\n**Goal:** a\n\n### [CK.02] 02: Two\n**Goal:** b\n\n### [CK.02] 03: Three\n**Goal:** c\n');
  };
  const decimalLater = () => fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
    '# Roadmap\n### Phase 5: Five\n**Goal:** a\n### Phase 5.1: Beta\n**Goal:** b\n### Phase 5.2: Gamma\n**Goal:** c\n');

  for (const [convention, setup, target, later, renamed, arg] of [
    ['decimal', decimalLater, '05.1-beta', '05.2-gamma', '05.2-01-PLAN.md', '5.1'],
    ['bracket', bracketLater, 'CK.02-02-two', 'CK.02-03-three', '03-01-PLAN.md', '2'],
  ]) {
    for (const [label, name, stopped] of [['no file it renames', 'notes.md', false], ['a file it renames', renamed, true]]) {
      test(`a later ${convention} folder with ${label} ${stopped ? 'needs' : 'does not need'} to be changeable`, () => {
        setup();
        const folder = (dir) => path.join(tmpDir, '.planning', 'phases', dir);
        for (const dir of [target, later]) fs.mkdirSync(folder(dir), { recursive: true });
        fs.writeFileSync(path.join(folder(later), name), '# x\n');
        const preload = writeMethodFailurePreload(tmpDir, 'accessSync', native(`${PHASES}/${later}`), 'EACCES');
        const result = runTools(['phase', 'remove', arg], tmpDir, { preload });
        assert.strictEqual(result.exitCode === 0, !stopped, result.stderr);
        assert.strictEqual(fs.existsSync(folder(target)), stopped);
        if (stopped) assert.ok(result.stderr.includes(`"${PHASES}/${later}" cannot be changed (EACCES)`), result.stderr);
      });
    }
  }

  for (const rel of [
    '02-PLAN-01-SUMMARY-final.md', 'plans/02-PLAN-01-summary.md', 'plans/PLAN-01-summary.md',
    'SUMMARY-PLAN-01.md', 'plans/SUMMARY-PLAN-01.md',
    'plans/sub/02-01-SUMMARY.md', 'research/x-SUMMARY.md', 'research/deep/er/SUMMARY.md',
  ]) {
    test(`refuses on ${rel} and deletes it with --force`, () => {
      write(rel, '# Text\n');
      const error = assertRefused(() => runGsdTools('phase remove 2', tmpDir));
      assert.ok(error.includes(REFUSAL(1)), error);
      assert.ok(error.includes(`"${rel}"`), error);
      assertRemoved(runGsdTools('phase remove 2 --force', tmpDir));
    });
  }

  test('removes a phase whose plans have "summary" in their slugs', () => {
    write('research/PLAN-01-summary-page.md', '# Plan\n');
    write('plans/sub/02-01-summary-page-PLAN.md', '# Plan\n');
    write('plans/02-01-summary-page-PLAN.md', '# Plan\n');
    assertRemoved(runGsdTools('phase remove 2', tmpDir));
  });

  test('an error inside a step is one message and one envelope', () => {
    bracketLater();
    const phases = path.join(tmpDir, '.planning', 'phases');
    cleanup(phases);
    for (const dir of ['CK.02-01-one', 'CK.02-02-two', 'CK.02-03-three']) {
      fs.mkdirSync(path.join(phases, dir), { recursive: true });
    }
    // The destination of the renumbering appears after the checks, right after the folder is set aside.
    const preload = path.join(tmpDir, 'collision-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      '  real.call(fs, a, b);',
      "  if (a.endsWith('CK.02-02-two') && String(b).includes('.removing-')) {",
      "    fs.mkdirSync(a.replace('CK.02-02-two', 'CK.02-02-three'), { recursive: true });",
      '  }',
      '};',
      '',
    ].join('\n'));
    const plain = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.notStrictEqual(plain.exitCode, 0, plain.stdout);
    assert.strictEqual(splitLines(plain.stderr.trim()).length, 1, plain.stderr);
    assert.ok(plain.stderr.includes('the destination already exists. Nothing was changed.'), plain.stderr);
    cleanup(path.join(phases, 'CK.02-02-three'));
    const json = runTools(['--json-errors', 'phase', 'remove', '2'], tmpDir, { preload });
    const envelope = JSON.parse(json.stderr);
    assert.ok(envelope.message.includes('the destination already exists. Nothing was changed.'), json.stderr);
  });

  for (const file of ['STATE.md', 'ROADMAP.md']) {
    test(`refuses with and without --force when ${file} is a folder`, () => {
      write('02-01-PLAN.md', '# Plan\n');
      const target = path.join(tmpDir, '.planning', file);
      cleanup(target);
      fs.mkdirSync(target);
      const error = assertRefusedEvenForced(['phase', 'remove', '2']);
      assert.ok(error.includes(`".planning/${file}" is a folder, not a file. Nothing was changed.`), error);
    });
  }

  for (const [label, name, stopped] of [['no file it renames', 'notes.md', false], ['a file it renames', '03-01-PLAN.md', true]]) {
    test(`a later folder with ${label} ${stopped ? 'needs' : 'does not need'} to be changeable`, () => {
      addLaterPhases('03-gamma');
      const later = path.join(tmpDir, '.planning', 'phases', '03-gamma');
      fs.renameSync(path.join(later, '03-01-PLAN.md'), path.join(later, name));
      const preload = writeMethodFailurePreload(tmpDir, 'accessSync', native(`${PHASES}/03-gamma`), 'EACCES');
      const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
      assert.strictEqual(result.exitCode === 0, !stopped, result.stderr);
      assert.strictEqual(fs.existsSync(phaseDir), stopped);
    });
  }

  const COPY = '.planning/.removing-ROADMAP.md';
  const DONE = 'the removal is done';

  test('a refusal over an unfinished removal gives only the old-numbers advice while ROADMAP.md equals the copy', () => {
    fs.mkdirSync(path.join(tmpDir, ...ASIDE.split('/')));
    fs.copyFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), path.join(tmpDir, ...COPY.split('/')));
    const error = assertRefusedEvenForced(['phase', 'remove', '2']);
    assert.ok(error.includes('ROADMAP.md is as it was before that removal'), error);
    assert.ok(error.includes('give the later folders in phases/ and their files their old numbers'), error);
    assert.ok(!error.includes(DONE), error);
  });

  for (const [label, copy] of [['differs from the copy', '# Roadmap\n'], ['has no copy to compare', null]]) {
    test(`a refusal over an unfinished removal names both cases when ROADMAP.md ${label}`, () => {
      fs.mkdirSync(path.join(tmpDir, ...ASIDE.split('/')));
      if (copy !== null) fs.writeFileSync(path.join(tmpDir, ...COPY.split('/')), copy);
      const error = assertRefusedEvenForced(['phase', 'remove', '2']);
      assert.ok(error.includes('If ROADMAP.md still lists the phase that was being removed'), error);
      assert.ok(error.includes('their old numbers'), error);
      assert.ok(error.includes(`If it no longer does, ${DONE}`), error);
      assert.ok(error.includes('do not run the removal again'), error);
    });
  }

  test('a refusal names at most five leftovers and prints no invisible character', () => {
    for (let i = 1; i <= 6; i += 1) fs.mkdirSync(path.join(tmpDir, '.planning', `.removing-0${i}-x\u202ey`));
    const error = assertRefusedEvenForced(['phase', 'remove', '2']);
    assert.ok(!error.includes('\u202e'), error);
    assert.ok(error.includes('u202e'), error);
    assert.ok(error.includes(' and 1 more'), error);
    assert.ok(!error.includes('.removing-06-'), error);
  });

  /** The ROADMAP.md copy cannot be deleted. */
  const keepCopy = `method === 'rmSync' && a.endsWith(${JSON.stringify(native(COPY))})`;

  /** Phase 2 has a folder and no ROADMAP.md entry, so removing it leaves ROADMAP.md as it was. */
  function unlistedPhase() {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n### Phase 1: Alpha\n**Goal:** a\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '# State\n\nTotal Phases: 3\n');
    write('02-01-PLAN.md', '# Plan\n');
  }

  test('a kill after STATE.md was written for a phase with no ROADMAP.md entry does not advise a retry alone', () => {
    unlistedPhase();
    const preload = path.join(tmpDir, 'die-after-state-preload.cjs');
    fs.writeFileSync(preload, [
      "const fs = require('node:fs');",
      'const real = fs.renameSync;',
      'fs.renameSync = function (a, b) {',
      '  const out = real.call(fs, a, b);',
      `  if (String(b).endsWith(${JSON.stringify(native('.planning/STATE.md'))})) process.exit(99);`,
      '  return out;',
      '};',
      '',
    ].join('\n'));
    const killed = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.strictEqual(killed.exitCode, 99, killed.stderr);
    const error = assertRefusedEvenForced(['phase', 'remove', '2']);
    assert.ok(!error.includes('ROADMAP.md is as it was before that removal'), error);
    assert.ok(error.includes(`If it no longer does, ${DONE}: check the phase count in STATE.md`), error);
  });

  test('a ROADMAP.md copy that cannot be deleted before STATE.md is written undoes the removal', () => {
    unlistedPhase();
    const before = snapshot();
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload: failWhen(['rmSync'], keepCopy) });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(result.stderr.includes('Nothing was changed.'), result.stderr);
    assert.ok(result.stderr.includes(`"${COPY}" could not be deleted`), result.stderr);
    assert.deepStrictEqual(snapshot().filter(([name]) => name !== '.removing-ROADMAP.md'), before);
  });

  for (const [label, git] of [['outside a git repository', false], ['inside one', true]]) {
    test(`a ROADMAP.md copy that cannot be deleted after a removal is reported and ${git ? 'hidden from git' : 'named'} (${label})`, () => {
      if (git) gitOrThrow(['init'], { cwd: tmpDir });
      write('02-01-PLAN.md', '# Plan\n');
      const result = runTools(['phase', 'remove', '2'], tmpDir, { preload: failWhen(['rmSync'], keepCopy) });
      assert.strictEqual(result.exitCode, 0, result.stderr);
      assert.deepStrictEqual(JSON.parse(result.stdout).roadmap_copy_left_behind, { path: COPY, code: 'EACCES', git_ignored: git });
      assert.ok(result.stderr.includes(`"${COPY}" could not be deleted (EACCES)`), result.stderr);
      if (!git) return;
      gitOrThrow(['add', '.planning'], { cwd: tmpDir });
      assert.ok(!splitLines(gitOrThrow(['ls-files', '--cached'], { cwd: tmpDir })).includes(COPY));
    });
  }

  test('an undo that restores everything but cannot delete the copy says nothing was changed', () => {
    write('02-01-PLAN.md', '# Plan\n');
    addLaterPhases('03-gamma');
    const before = snapshot();
    const preload = failWhen(['renameSync', 'rmSync'],
      `(${keepCopy}) || (method === 'renameSync' && a.endsWith(${JSON.stringify(native(`${PHASES}/03-gamma`))}))`);
    const result = runTools(['phase', 'remove', '2'], tmpDir, { preload });
    assert.notStrictEqual(result.exitCode, 0, result.stdout);
    assert.ok(result.stderr.includes('Nothing was changed.'), result.stderr);
    assert.ok(result.stderr.includes(`"${COPY}" could not be deleted`), result.stderr);
    assert.ok(!result.stderr.includes('could not be undone'), result.stderr);
    assert.deepStrictEqual(snapshot().filter(([name]) => name !== '.removing-ROADMAP.md'), before);
  });

});

// #7521: the shell blocks that read `phases/` with dot names included, or recursively, leave the leftovers out.
describe('documented shell blocks do not take a removal leftover for a phase (#7521)', () => {
  const { span, runBash } = require('./helpers/doc-bash-span.cjs');
  const LEFTOVERS = ['.removing-02-beta', '.removed-02-beta-0a1b2c3d'];
  const FILES = ['01-CONTEXT.md', '01-LEARNINGS.md', '01-UAT.md', '01-VERIFICATION.md'];

  function fixture(t) {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const planning = path.join(tmpDir, '.planning');
    for (const dir of ['01-alpha', ...LEFTOVERS]) {
      fs.mkdirSync(path.join(planning, 'phases', dir), { recursive: true });
      for (const file of FILES) fs.writeFileSync(path.join(planning, 'phases', dir, file), 'future phase\n');
    }
    return { tmpDir, root: planning.split(path.sep).join('/') };
  }

  const loop = ['(shopt -s nullglob dotglob', 'for f in'];
  const BLOCKS = [
    ['gsd-core/references/autonomous-smart-discuss.md', ...loop],
    ['gsd-core/workflows/discuss-phase-assumptions.md', ...loop],
    ['gsd-core/workflows/graduation.md', ...loop],
    ['gsd-core/workflows/import.md', ...loop],
    ['gsd-core/workflows/verify-work.md', ...loop],
    ['gsd-core/workflows/discuss-phase.md', '(shopt -s dotglob||', '(shopt -s dotglob||'],
    ['gsd-core/workflows/execute-phase/steps/regression-gate.md', 'PRIOR_VERIFICATIONS=$(shopt', 'PRIOR_VERIFICATIONS=$(shopt'],
    ['gsd-core/workflows/progress/steps/forensic-audit.md', 'grep -rl "defer to Phase', 'grep -rl "defer to Phase'],
  ];

  for (const [file, from, through] of BLOCKS) {
    test(`${file} lists no file from a leftover`, (t) => {
      const { root } = fixture(t);
      const result = runBash(span(file, from, through), { stdout: '', rc: 0 }, {
        setE: false,
        preamble: [`PLANNING_ROOT='${root}'`, 'PHASE_DIR=/nonexistent', 'GRADUATION_WINDOW=99'],
        probe: 'printf \'%s\\n\' "${PRIOR_VERIFICATIONS:-}"',
      });
      assert.ok(result.stdout.includes('01-alpha/'), result.stdout + result.stderr);
      assert.ok(!result.stdout.includes('.remov'), result.stdout);
    });
  }

  test('the phase reset before a new milestone does not archive a leftover', (t) => {
    const { tmpDir, root } = fixture(t);
    const lines = span('gsd-core/workflows/new-milestone/steps/reset-phase-safety.md', 'mkdir -p "${phase_archive_path}"', 'fi');
    const result = runBash(lines, { stdout: '', rc: 0 }, {
      preamble: [`phases_dir='${root}/phases'`, `phase_archive_path='${root}/archive'`],
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning', 'archive')), ['01-alpha']);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.planning', 'phases')).sort(), [...LEFTOVERS].sort());
  });
});

// #7521: what `phase remove` sets aside or keeps under `phases/` is not a phase to anything that reads it.
describe('a removal leftover under phases/ is not a phase (#7521)', () => {
  const LEFTOVER_NOTE = 'LEFTOVERMARK';
  const conventions = [
    {
      name: 'legacy',
      config: {},
      roadmap: '# Roadmap\n\n## v1.0 Current\n\n### Phase 1: Alpha\n**Goal:** a\n\n### Phase 2: Gamma\n**Goal:** c\n',
      dirs: ['01-alpha', '02-gamma'],
      leftovers: ['.removed-02-beta-0a1b2c3d', '.removing-03-delta'],
    },
    {
      name: 'bracket',
      config: { project_code: 'CK', phase_id_convention: 'bracket' },
      roadmap: '# Roadmap\n\n## [CK.02] v2.0 — Current\n\n### [CK.02] 01: Alpha\n**Goal:** a\n\n### [CK.02] 02: Gamma\n**Goal:** c\n',
      dirs: ['CK.02-01-alpha', 'CK.02-02-gamma'],
      leftovers: ['.removed-CK.02-02-beta-0a1b2c3d', '.removing-CK.02-03-delta'],
    },
  ];
  const READERS = [
    ['phases', 'list'], ['roadmap', 'analyze'], ['init', 'progress'], ['init', 'new-milestone'], ['init', 'milestone-op'],
    ['history-digest'], ['phases', 'clear'], ['phases', 'clear', '--confirm'], ['validate', 'health'],
    ['planning', 'inspect'], ['progress'], ['phase', 'next-decimal', '2'], ['find-phase', '2'], ['audit-uat'],
    ['phase', 'complete', '2'], ['milestone', 'complete', 'v2.0'],
  ];

  /** One command on a fresh project, with or without the leftovers; the project root and dates are masked. */
  function answer(t, convention, args, withLeftovers) {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const phases = path.join(tmpDir, '.planning', 'phases');
    const write = (rel, content) => {
      const full = path.join(tmpDir, '.planning', rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    };
    write('config.json', JSON.stringify(convention.config));
    write('ROADMAP.md', convention.roadmap);
    write('STATE.md', '---\nmilestone: v2.0\n---\n\n# State\n');
    for (const dir of convention.dirs) write(`phases/${dir}/01-01-PLAN.md`, '# Plan\n');
    const leftovers = withLeftovers ? convention.leftovers : [];
    for (const dir of leftovers) {
      write(`phases/${dir}/02-01-PLAN.md`, '# Plan\n');
      write(`phases/${dir}/02-01-SUMMARY.md`, `---\nphase: "${LEFTOVER_NOTE}"\nkey-decisions:\n  - ${LEFTOVER_NOTE}\n---\n`);
      write(`phases/${dir}/02-UAT.md`, `---\nstatus: testing\n---\n\n### 1. ${LEFTOVER_NOTE}\nexpected: x\nresult: pending\n`);
    }
    const result = runGsdTools(args, tmpDir);
    for (const dir of leftovers) assert.ok(fs.existsSync(path.join(phases, dir)), `${args.join(' ')} moved ${dir}`);
    const text = String(result.output || result.error)
      .split(fs.realpathSync(tmpDir)).join('ROOT')
      .split(tmpDir).join('ROOT')
      .replace(/\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?/g, 'DATE');
    return [result.success, text];
  }

  for (const convention of conventions) {
    for (const args of READERS) {
      test(`\`${args.join(' ')}\` does not take a leftover for a phase (${convention.name})`, (t) => {
        const plain = answer(t, convention, args, false);
        const withLeftovers = answer(t, convention, args, true);
        // `validate health` says that a removal did not finish (W034); it is the one answer that may change.
        if (args[0] === 'validate') assert.doesNotMatch(withLeftovers[1], /W005|W007|W019|removed-/);
        else assert.deepStrictEqual(withLeftovers, plain);
      });
    }
  }
});
