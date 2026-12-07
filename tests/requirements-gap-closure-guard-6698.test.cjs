// allow-test-rule: source-text-is-the-product the workflow, reference and agent .md files are the runtime instructions (#6698)
'use strict';

// #6698: after verification returns gaps_found the revert moves the phase's requirements to `Gaps Found`;
// the gap-closure plan's executor then ran the ordinary update_requirements step and marked them Complete
// again before the verifier re-ran. `requirements.ready-ids` is the one gate every completion writer calls,
// so it now withholds every ID of a plan whose frontmatter says `gap_closure: true`.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { runGsdTools, createTempProject, cleanup, TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

const REQUIREMENTS = `# Requirements

## Feature

- [ ] **G-01**: reverted by the failed verification
- [ ] **G-02**: reverted by the failed verification
- [ ] **N-01**: ordinary requirement

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| G-01 | Phase 5 | Gaps Found |
| G-02 | Phase 5 | Gaps Found |
| N-01 | Phase 5 | Pending |
`;

describe('#6698 requirements.ready-ids withholds a gap-closure plan', () => {
  let tmpDir;
  let phaseDir;
  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), REQUIREMENTS);
    phaseDir = path.join(tmpDir, '.planning', 'phases', '05-05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
  });
  afterEach(() => cleanup(tmpDir));

  const writePlan = (name, flag, reqs, { summary = true } = {}) => {
    const plan = path.join(phaseDir, `${name}-PLAN.md`);
    const gap = flag === undefined ? '' : `gap_closure: ${flag}\n`;
    fs.writeFileSync(plan, `---\nphase: 05-05\nplan: ${name}\n${gap}requirements: [${reqs.join(', ')}]\n---\nbody\n`);
    if (summary) fs.writeFileSync(path.join(phaseDir, `${name}-SUMMARY.md`), 'done\n');
    return plan;
  };
  const readyIds = (plan, ids) => JSON.parse(runGsdTools(['query', 'requirements.ready-ids', plan, ...ids], tmpDir).output);
  const requirements = () => fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf8');

  test('a gap_closure: true plan gets no ready IDs; every cited ID is reported blocked', () => {
    const plan = writePlan('05-05-02-gap', 'true', ['G-01', 'G-02']);
    const out = readyIds(plan, ['G-01', 'G-02']);
    assert.deepEqual(out.ready, []);
    assert.deepEqual(out.blocked, ['G-01', 'G-02']);
    assert.equal(out.total, 2);
    assert.equal(out.gap_closure, true);
  });

  test('a quoted "true" reads the same as true', () => {
    const plan = writePlan('05-05-02-gap', '"true"', ['G-01']);
    assert.deepEqual(readyIds(plan, ['G-01']).ready, []);
  });

  for (const [label, flag] of [['false', 'false'], ['absent', undefined], ['True', 'True'], ['yes', 'yes'], ['a list', '[true]'], ['empty', '']]) {
    test(`control: gap_closure ${label} is an ordinary plan and its IDs are ready`, () => {
      const plan = writePlan('05-05-02-plain', flag, ['G-01', 'N-01']);
      const out = readyIds(plan, ['G-01', 'N-01']);
      assert.deepEqual(out.ready, ['G-01', 'N-01']);
      assert.deepEqual(out.blocked, []);
      assert.equal(out.gap_closure, undefined);
    });
  }

  test('boundary: 0 IDs keeps the existing empty answer; 1 and 2 IDs are withheld', () => {
    const plan = writePlan('05-05-02-gap', 'true', ['G-01', 'G-02']);
    assert.deepEqual(readyIds(plan, []), { ready: [], blocked: [], total: 0 });
    assert.deepEqual(readyIds(plan, ['G-01']).blocked, ['G-01']);
    assert.deepEqual(readyIds(plan, ['G-01', 'G-02']).blocked, ['G-01', 'G-02']);
  });

  test('a shared ID declared by a finished ordinary plan is still withheld for the gap plan, and ordinary plans still complete it', () => {
    writePlan('05-05-01-first', undefined, ['G-01']);
    const gap = writePlan('05-05-02-gap', 'true', ['G-01']);
    assert.deepEqual(readyIds(gap, ['G-01']).ready, []);
    const first = path.join(phaseDir, '05-05-01-first-PLAN.md');
    assert.deepEqual(readyIds(first, ['G-01']).ready, ['G-01']);
  });

  test('the update_requirements block of execute-plan.md leaves a Gaps Found row and its checkbox alone for a gap plan', (t) => {
    const skip = skipUnless('bash', 'jq'); if (skip) return t.skip(skip);
    const plan = writePlan('05-05-02-gap', 'true', ['G-01', 'G-02']);
    runUpdateRequirements(plan, 'G-01 G-02');
    const out = requirements();
    assert.match(out, /- \[ \] \*\*G-01\*\*/);
    assert.match(out, /\| G-01 \| Phase 5 \| Gaps Found \|/);
    assert.match(out, /\| G-02 \| Phase 5 \| Gaps Found \|/);
  });

  test('control: the same block on an ordinary plan completes the IDs', (t) => {
    const skip = skipUnless('bash', 'jq'); if (skip) return t.skip(skip);
    const plan = writePlan('05-05-02-plain', 'false', ['G-01']);
    runUpdateRequirements(plan, 'G-01');
    const out = requirements();
    assert.match(out, /- \[x\] \*\*G-01\*\*/);
    assert.match(out, /\| G-01 \| Phase 5 \| Complete \|/);
  });

  test('control: requirements.mark-complete itself still advances a Gaps Found row (phase completion path unchanged)', () => {
    runGsdTools(['query', 'requirements.mark-complete', 'G-01'], tmpDir);
    assert.match(requirements(), /\| G-01 \| Phase 5 \| Complete \|/);
  });

  test('property: a gap plan withholds every ID; an ordinary single plan releases every ID', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom('G-01', 'G-02', 'N-01'), { minLength: 1, maxLength: 3 }),
        fc.constantFrom('true', '"true"', "'true'"),
        fc.constantFrom('false', 'True', 'yes', '[true]', ''),
        (ids, gapFlag, plainFlag) => {
          const g = readyIds(writePlan('05-05-02-gap', gapFlag, ['G-01', 'G-02', 'N-01']), ids);
          const p = readyIds(writePlan('05-05-03-plain', plainFlag, ['G-01', 'G-02', 'N-01']), ids);
          return g.ready.length === 0 && JSON.stringify(g.blocked) === JSON.stringify(ids) &&
            JSON.stringify(p.ready) === JSON.stringify(ids);
        },
      ),
      { seed: 6698, numRuns: 12 },
    );
  });

  function runUpdateRequirements(planPath, reqIds) {
    const block = extractBashBlockContaining(read('gsd-core', 'workflows', 'execute-plan.md'), 'requirements.ready-ids ${GSD_WS');
    const script = [`gsd_run() { node "${TOOLS_PATH}" "$@"; }`, `PLAN_PATH="${planPath}"`, `REQ_IDS="${reqIds}"`, block].join('\n');
    const r = runHook('-c', [script], {
      interpreter: 'bash',
      cwd: tmpDir,
      timeoutMs: PROBE_TIMEOUT_MS,
      env: { ...process.env, ...TEST_ENV_BASE },
    });
    assert.equal(r.exitCode, 0, r.stderr);
  }
});

describe('#6698 every requirement-completion writer goes through requirements.ready-ids', () => {
  const SURFACES = {
    'execute-plan.md': read('gsd-core', 'workflows', 'execute-plan.md'),
    'post-wave-requirements.md': read('gsd-core', 'workflows', 'execute-phase', 'steps', 'post-wave-requirements.md'),
    'executor-ready-ids-gate.md': read('gsd-core', 'references', 'executor-ready-ids-gate.md'),
    'agents/gsd-executor.md': read('agents', 'gsd-executor.md'),
    'pi/package-agents/gsd-executor.md': read('pi', 'package-agents', 'gsd-executor.md'),
  };

  for (const [name, text] of Object.entries(SURFACES)) {
    test(`${name} asks ready-ids before any mark-complete`, () => {
      const ready = text.search(/requirements[. ]ready-ids/);
      const mark = text.search(/requirements[. ]mark-complete/);
      assert.ok(ready >= 0, 'must call requirements.ready-ids');
      assert.ok(mark < 0 || ready < mark, 'ready-ids must come first');
    });
  }

  test('every bash block that calls mark-complete first calls ready-ids in the same block', () => {
    for (const [name, text] of Object.entries(SURFACES)) {
      const lines = text.split(/\r?\n/);
      for (const rec of scanFencedBlocks(lines)) {
        if (!/^(?:bash|sh)$/.test(rec.infoString) || rec.closeLineIdx < 0) continue;
        const block = lines.slice(rec.openLineIdx + 1, rec.closeLineIdx).join('\n');
        const mark = block.search(/requirements[. ]mark-complete/);
        if (mark < 0) continue;
        const ready = block.search(/requirements[. ]ready-ids|_ready_ids\b/);
        assert.ok(ready >= 0 && ready < mark, `${name}: a block marks completion without asking ready-ids first`);
      }
    }
  });

  test('the executor agent copies load the shared gate reference, so no copy marks completion on its own', () => {
    assert.match(SURFACES['agents/gsd-executor.md'], /executor-ready-ids-gate\.md/);
    assert.match(SURFACES['pi/package-agents/gsd-executor.md'], /executor-ready-ids-gate\.md/);
    assert.match(SURFACES['executor-ready-ids-gate.md'], /requirements\.ready-ids/);
  });
});
