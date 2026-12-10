/**
 * #6914 — mvp-phase step 2 reads the target phase's disk status from
 * `roadmap.analyze` rows, which publish `number` (not `phase_number`). The
 * status guard must see the real status, or it never refuses an active phase.
 * Runs the workflow's own step-2 lines against real `roadmap analyze` output.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const WORKFLOW = fs.readFileSync(
  path.join(__dirname, '..', 'gsd-core', 'workflows', 'mvp-phase.md'),
  'utf-8',
);

// The step-2 DISK_STATUS lookup plus the status mapping, verbatim.
function statusSnippet() {
  const lines = splitLines(WORKFLOW);
  const start = lines.findIndex((l) => l.startsWith('DISK_STATUS=$(echo "$ANALYZE"'));
  assert.ok(start >= 0, 'DISK_STATUS lookup present in mvp-phase.md');
  const end = lines.findIndex((l, i) => i > start && l === 'fi');
  assert.ok(end > start, 'status mapping closes with fi');
  return lines.slice(start, end + 1).join('\n');
}

function statusOf(analyzeJson, phase) {
  const script = `${statusSnippet()}\nprintf '%s' "$STATUS"`;
  const r = runHook('-c', [script], {
    interpreter: 'bash',
    env: { ...process.env, ANALYZE: analyzeJson, PHASE: phase },
    timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
  });
  assert.strictEqual(r.exitCode, 0, r.stderr);
  return r.stdout;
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
