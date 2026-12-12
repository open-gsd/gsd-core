'use strict';

/**
 * Writer-contract + parity tests for the #4546 deferred-follow-up promotion.
 *
 * Two surfaces own the deferral contract:
 *   - the WRITER: `uat.record-result --deferred` (src/uat.cts, #6390), which
 *     writes `reason: "Deferred follow-up: {text}"` from the prefix the
 *     predicate exports, and gsd-core/workflows/verify-work.md, whose
 *     complete_session step must offer 999.x promotion of the Deferred
 *     Follow-Ups section (reusing next.md's prior_phase_completeness entry
 *     shape);
 *   - the READER: the UAT predicate (src/uat-predicate.cts), which must treat
 *     that row as non-blocking.
 *
 * The parity test drives the writer's OWN output through the real predicate:
 * if either side changes its half of the contract, it fails.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { evaluateUatPassed } = require('../gsd-core/bin/lib/uat-predicate.cjs');
const { recordUatResult } = require('../gsd-core/bin/lib/uat.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { cleanup, createTempDir } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const VERIFY_WORK_PATH = path.join(ROOT, 'gsd-core', 'workflows', 'verify-work.md');
const NEXT_PATH = path.join(ROOT, 'gsd-core', 'workflows', 'next.md');

function readWorkflow(p) {
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

/** Extract the body of a named <step> block from a workflow, or throw. */
function stepBlock(src, stepName, label) {
  const start = src.indexOf(`<step name="${stepName}">`);
  assert.ok(start !== -1, `${label} must contain <step name="${stepName}">`);
  const end = src.indexOf('</step>', start);
  assert.ok(end !== -1, `<step name="${stepName}"> must be closed`);
  return src.slice(start, end);
}

describe('verify-work deferred follow-up promotion (#4546)', () => {
  const verifyWork = readWorkflow(VERIFY_WORK_PATH);

  test('the verb\'s deferred row passes the predicate (#4546 parity, #6390)', (t) => {
    const tmpDir = createTempDir('gsd-4546-parity-');
    t.after(() => cleanup(tmpDir));
    const content = [
      '---', 'status: testing', '---', '',
      '## Tests', '',
      '### 1. Test A', 'expected: A', 'result: pass', '',
      '### 2. Test B', 'expected: B', 'result: [pending]', '',
    ].join('\n');
    const written = recordUatResult(content, {
      test: 2, result: 'skipped', deferred: true, reason: 'nice to have, next version', phaseNum: '01',
    }).content;
    fs.writeFileSync(path.join(tmpDir, 'phase-UAT.md'), written, 'utf8');
    const report = evaluateUatPassed(tmpDir);
    assert.strictEqual(report.passed, true,
      `the writer's own deferred row must be non-blocking to the reader: ${JSON.stringify(report.blockers)}`);
    assert.strictEqual(report.checks.find((c) => c.test === 2).deferred, true);
  });

  test('complete_session offers 999.x promotion of deferred follow-ups (#4546)', () => {
    const block = stepBlock(verifyWork, 'complete_session', 'verify-work.md');

    // Detection: the step must read the Deferred Follow-Ups section the
    // process_response step writes (same section name, exact).
    assert.match(block, /Deferred Follow-Ups/,
      'complete_session must consult the Deferred Follow-Ups section');

    // An OFFER (not silent auto-mutation): the literal [P]/[K] choice pair
    // must exist — a bare prose 'offer' would satisfy nothing testable.
    assert.match(block, /\[P\] Promote to ROADMAP\.md 999\.x backlog/,
      'complete_session must present the [P] promote choice');
    assert.match(block, /\[K\] Keep them in the UAT file only/,
      'complete_session must present the [K] keep choice');

    // The promoted entry reuses next.md's exact mechanism shape.
    const nextWork = readWorkflow(NEXT_PATH);
    const nextBlock = stepBlock(nextWork, 'prior_phase_completeness', 'next.md');
    const nextShapeMarkers = ['### Phase 999.', '**Goal:**', '**Source phase:**', '**Deferred at:**'];
    for (const marker of nextShapeMarkers) {
      assert.ok(nextBlock.includes(marker),
        `next.md prior_phase_completeness entry shape must contain ${marker} (fixture sanity)`);
      assert.match(block, new RegExp(escapeRegex(marker)),
        `complete_session promotion entry must reuse the next.md shape marker: ${marker}`);
    }

    // The deferral record is committed scoped to the roadmap.
    assert.match(block, /--files[^\n]*ROADMAP\.md/,
      'the promotion commit must be scoped to .planning/ROADMAP.md via --files');
  });
});
