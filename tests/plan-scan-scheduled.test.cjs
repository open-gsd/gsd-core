'use strict';

/**
 * #7291 — `scheduledPlanFiles`, the plan list `phase-plan-index` and the verify-command readers share.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanup, runGsdTools } = require('./helpers.cjs');
const { probePhaseVerifyCommands } = require('../gsd-core/bin/lib/verify-command-grounding.cjs');
const { planIdFromFile } = require('../gsd-core/bin/lib/plan-document.cjs');
const { scanPhasePlans, scheduledPlanFiles } = require('../gsd-core/bin/lib/plan-scan.cjs');

let ROOT = '';
before(() => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7291-'));
});
after(() => {
  if (ROOT) cleanup(ROOT);
});

describe('#7291 — one scheduled plan list', () => {
  test('reader and index list the same plans', () => {
    const phaseDir = path.join(ROOT, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(path.join(phaseDir, 'plans'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Alpha\n', 'utf8');
    const scheduled = ['01-01-PLAN.md', 'PLAN.md', 'plans/PLAN-03.md'];
    const excluded = ['01-02-PLAN.md', '01-04-PLAN-OUTLINE.md', '01-05-PLAN-REVIEW.md', '01-PLAN-01-foundation.md', 'plan.md.bak'];
    for (const rel of [...scheduled, ...excluded]) {
      const superseded = rel === '01-02-PLAN.md' ? '---\nstatus: superseded\n---\n\n' : '';
      fs.writeFileSync(path.join(phaseDir, rel), `${superseded}<automated>echo ${rel}</automated>\n`, 'utf8');
    }

    assert.deepEqual(scheduledPlanFiles(scanPhasePlans(phaseDir)), scheduled);

    const probed = probePhaseVerifyCommands({ phaseDir, projectRoot: ROOT });
    assert.deepEqual(probed.commands.map((c) => c.plan), scheduled);

    const index = runGsdTools(['query', 'phase-plan-index', '1'], ROOT);
    assert.ok(index.success, index.error);
    assert.deepEqual(
      JSON.parse(index.output).plans.map((p) => p.id).sort(),
      scheduled.map(planIdFromFile).sort(),
    );
  });
});
