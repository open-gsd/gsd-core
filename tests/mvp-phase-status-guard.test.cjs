/**
 * #6914 — mvp-phase step 2 reads the target phase's disk status from
 * `roadmap.analyze` rows, which publish `number` (not `phase_number`). The
 * status guard must see the real status, or it never refuses an active phase.
 * The workflow's jq filter is pinned and its join replayed on real `roadmap analyze` output.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const WORKFLOW = fs.readFileSync(
  path.join(__dirname, '..', 'gsd-core', 'workflows', 'mvp-phase.md'),
  'utf-8',
);

// The step-2 DISK_STATUS lookup's jq filter, verbatim. No jq binary is assumed
// (Linux CI images lack it), so the filter is pinned structurally and its
// join semantics are replayed in JS against real `roadmap analyze` output.
const JQ_RE = /DISK_STATUS=\$\(echo "\$ANALYZE" \| jq -r --arg p "\$PHASE" '([^']{1,300})' \| head -1\)/;
const stripPad = (v) => String(v).replace(/^0+(?=[0-9])/, '');

function filterOf() {
  const m = WORKFLOW.match(JQ_RE);
  assert.ok(m, 'mvp-phase.md carries the DISK_STATUS jq lookup');
  return m[1];
}

// Mirrors `.phases[]|select(((.number//.phase_number|tostring|n))==($p|n))|.disk_status`
// and the status mapping that follows it in the workflow.
function statusOf(analyzeJson, phase) {
  const hit = JSON.parse(analyzeJson).phases.find((row) => {
    const key = row.number ?? row.phase_number;
    return key !== undefined && key !== null && stripPad(key) === stripPad(phase);
  });
  const disk = hit ? hit.disk_status : '';
  if (disk === 'complete') return 'completed';
  if (['planned', 'partial', 'executed'].includes(disk)) return 'in_progress';
  return 'not_started';
}

describe('mvp-phase status guard reads roadmap.analyze rows (#6914)', () => {
  let tmpDir;
  let analyzed;
  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n## v1.0.0\n\n### Phase 1: Alpha\n**Goal:** a\n\n### Phase 2: Beta\n**Goal:** b\n',
    );
    const dir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '---\nphase: 1\nplan: 1\n---\n# Plan\n');
    const r = runGsdTools('roadmap analyze --raw', tmpDir);
    assert.ok(r.success, r.error);
    analyzed = r.output;
  });
  afterEach(() => { cleanup(tmpDir); });

  test('the lookup selects rows by the published `number`, with zero-padding stripped on both sides', () => {
    const filter = filterOf();
    assert.ok(filter.includes('.number//.phase_number'), `must read .number first: ${filter}`);
    assert.ok(filter.includes('sub("^0+(?=[0-9])";"")'), `must strip leading zeros: ${filter}`);
  });

  test('a planned phase is in_progress, so the guard refuses it', () => {
    assert.strictEqual(statusOf(analyzed, '1'), 'in_progress');
  });

  test('a zero-padded phase argument still matches its row', () => {
    assert.strictEqual(statusOf(analyzed, '01'), 'in_progress');
  });

  test('a phase with no plans stays not_started and an unknown phase is not_started', () => {
    assert.strictEqual(statusOf(analyzed, '2'), 'not_started');
    assert.strictEqual(statusOf(analyzed, '99'), 'not_started');
  });
});
