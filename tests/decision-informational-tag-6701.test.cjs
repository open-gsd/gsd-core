'use strict';

// #6701: telling a user to tag a decision `[informational]` must show the form that parses, a tag written
// in the natural place (after the bold id) must not be silently ignored, and the gap analysis must exclude
// the same non-trackable decisions the coverage gate excludes.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { parseDecisions } = require('../gsd-core/bin/lib/decisions.cjs');
const { buildPlanMessage } = require('../gsd-core/bin/lib/decision-coverage-support.cjs');
const gate = require('../gsd-core/bin/lib/gate-decision-coverage-plan.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');

const block = (...lines) => ['<decisions>', ...lines, '</decisions>', ''].join('\n');

describe('#6701 the failure message shows the tag form that parses', () => {
  const message = buildPlanMessage([{ id: 'D-10', text: 'Review before verify', category: 'Flow' }]);

  test('the message names the in-bold form', () => {
    assert.ok(message.includes('**D-NN [informational]:**'), message);
  });

  test('the form the message shows really parses as non-trackable', () => {
    const [d] = parseDecisions(block('- **D-10 [informational]:** Review before verify'));
    assert.equal(d.trackable, false);
    assert.deepEqual(d.tags, ['informational']);
  });
});

describe('#6701 a body-leading tag is honored, never silently trackable', () => {
  test('`- **D-10:** [informational] text` is non-trackable with the tag recorded', () => {
    const [d] = parseDecisions(block('- **D-10:** [informational] Review before verify'));
    assert.equal(d.trackable, false);
    assert.deepEqual(d.tags, ['informational']);
    assert.equal(d.text, 'Review before verify');
  });

  test('every non-trackable tag is honored in the body-leading position, alone or listed', () => {
    for (const tag of ['informational', 'folded', 'deferred', 'informational, deferred']) {
      const [d] = parseDecisions(block(`- **D-10:** [${tag}] Some rule`));
      assert.equal(d.trackable, false, tag);
    }
  });

  test('a body-leading bracket that is not a non-trackable tag stays ordinary text', () => {
    for (const lead of ['[see D-3] text', '[informational-ish] text', '[] text']) {
      const [d] = parseDecisions(block(`- **D-10:** ${lead}`));
      assert.equal(d.trackable, true, lead);
      assert.deepEqual(d.tags, [], lead);
      assert.equal(d.text, lead, lead);
    }
  });

  test('the other titled-colon and em-dash forms honor a body-leading tag too', () => {
    const [a] = parseDecisions(block('- **D-10: Title.** [informational] body'));
    assert.equal(a.trackable, false);
    const [b] = parseDecisions(block('- **D-11** — [deferred] body'));
    assert.equal(b.trackable, false);
    const [c] = parseDecisions(block('- **D-12 — Title** [deferred] body'));
    assert.equal(c.trackable, false);
  });

  test('several leading non-trackable brackets are all consumed; a trailing ordinary bracket is kept', () => {
    const [d] = parseDecisions(block('- **D-10:** [informational] [deferred] [see D-3] text'));
    assert.equal(d.trackable, false);
    assert.deepEqual(d.tags, ['informational', 'deferred']);
    assert.equal(d.text, '[see D-3] text');
  });
});

describe('#6701 gap analysis and the gate agree on which decisions are trackable', () => {
  const CONTEXT = [
    '<decisions>',
    '### Flow',
    '- **D-01:** An ordinary rule nobody cites',
    '- **D-02 [informational]:** Review and fix before verification',
    '- **D-03:** [informational] Same, tag written after the id',
    '- **D-04 [folded]:** Folded in from a todo',
    '- **D-05 [deferred]:** Later phase',
    "### Claude's Discretion",
    '- **D-06:** Left to the agent',
    '</decisions>',
    '',
  ].join('\n');

  function gapRows(context) {
    const tmp = createTempProject();
    try {
      const phaseDir = path.join(tmp, '.planning', 'phases', '01-x');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, '01-CONTEXT.md'), context);
      fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n\nNothing cited here.\n');
      const r = runGsdTools(['gap-analysis', '--phase-dir', phaseDir], tmp);
      assert.ok(r.success, r.error);
      return JSON.parse(r.output).rows;
    } finally {
      cleanup(tmp);
    }
  }

  test('only the trackable decision is reported uncovered', () => {
    assert.deepEqual(gapRows(CONTEXT).map((r) => [r.item, r.status]), [['D-01', 'Not covered']]);
  });

  test('an uncited trackable decision is still listed, a cited one is covered', () => {
    const rows = gapRows(block('- **D-01:** Rule one', '- **D-02:** Rule two', '- **D-03 [informational]:** Ignored'));
    assert.deepEqual(rows.map((r) => r.item).sort(), ['D-01', 'D-02']);
  });

  /** The ids the decision-coverage plan gate reports uncovered for `context` and a plan citing nothing. */
  function gateUncovered(context) {
    const tmp = createTempProject('gate-6701-');
    try {
      const phase = '.planning/phases/01-x';
      fs.mkdirSync(path.join(tmp, phase), { recursive: true });
      fs.writeFileSync(path.join(tmp, phase, '01-CONTEXT.md'), context);
      fs.writeFileSync(path.join(tmp, phase, '01-01-PLAN.md'), '# Plan\n\nNothing cited here.\n');
      const verdict = gate.evaluateDecisionCoveragePlan({
        ctx: resolveProjectContext(tmp),
        args: [phase, '--context', `${phase}/01-CONTEXT.md`],
      });
      return verdict.payload.uncovered.map((u) => u.id).sort();
    } finally {
      cleanup(tmp);
    }
  }

  test('parity: the gap rows are exactly the ids the coverage gate reports uncovered', () => {
    assert.deepEqual(gapRows(CONTEXT).map((r) => r.item).sort(), gateUncovered(CONTEXT));
    assert.deepEqual(gateUncovered(CONTEXT), ['D-01']);
  });

  test('property: for any mix of tags, gap rows equal the parser trackable ids', () => {
    const forms = [
      (id) => `- **${id}:** rule`,
      (id) => `- **${id} [informational]:** rule`,
      (id) => `- **${id}:** [informational] rule`,
      (id) => `- **${id} [folded]:** rule`,
      (id) => `- **${id}:** [deferred] rule`,
    ];
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: forms.length - 1 }), { minLength: 1, maxLength: 5 }), (picks) => {
        const ctx = block(...picks.map((f, i) => forms[f](`D-${String(i + 1).padStart(2, '0')}`)));
        const want = gateUncovered(ctx);
        const got = gapRows(ctx).map((r) => r.item).sort();
        return JSON.stringify(got) === JSON.stringify(want);
      }),
      // Each run builds two temp projects and spawns the gap-analysis CLI, so the run count stays small; the
      // five tag forms are few enough that 12 runs over 1-5 decisions cover every pairing in practice.
      { numRuns: 12 },
    );
  });
});

describe('#6701 the CONTEXT.md template and the plan-phase workflow show the tag form', () => {
  // allow-test-rule: <runtime-contract-is-the-product> the template and the workflow text are what the discuss
  // and plan agents read; the tag form and the multi-rule guidance are the contract.
  const template = fs.readFileSync(path.join(WORKFLOWS, 'discuss-phase', 'templates', 'context.md'), 'utf8');
  const planPhase = fs.readFileSync(path.join(WORKFLOWS, 'plan-phase.md'), 'utf8');

  test('the template shows the in-bold tag form', () => {
    assert.ok(template.includes('**D-NN [informational]:**'));
  });

  test('the template says what to do with a multi-rule decision and with a process step', () => {
    assert.match(template, /several rules/i);
    assert.match(template, /process step/i);
  });

  test('plan-phase shows the in-bold tag form where it tells the user to tag', () => {
    assert.ok(planPhase.includes('**D-NN [informational]:**'));
  });
});
