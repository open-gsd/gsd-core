'use strict';

/**
 * 6985-plan-requirements-gate.test.cjs — the planner prompt's field table says
 * which gate enforces each plan frontmatter field, and the two validators agree
 * on the schema-checked ones (#6985).
 *
 * The prompt is the shipped product document: markdown is the product.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { PLAN_REQUIRED_FIELDS } = require('../gsd-core/bin/lib/frontmatter.cjs');
const { parseMarkdownTable } = require('../gsd-core/bin/lib/markdown-table.cjs');

const PLANNER = fs.readFileSync(path.join(__dirname, '..', 'agents', 'gsd-planner.md'), 'utf8');

// A quick plan's shape: every required field, no `requirements`.
const FIELDS = {
  phase: ['phase: 01-test'],
  plan: ['plan: 01'],
  type: ['type: execute'],
  wave: ['wave: 1'],
  depends_on: ['depends_on: []'],
  files_modified: ['files_modified: [some/file.ts]'],
  autonomous: ['autonomous: true'],
  must_haves: ['must_haves:', '  truths:', '    - "something is true"'],
};

function planWithout(omitted) {
  const frontmatter = Object.entries(FIELDS)
    .filter(([key]) => key !== omitted)
    .flatMap(([, lines]) => lines);
  return [
    '---', ...frontmatter, '---', '',
    '<task type="auto">',
    '  <name>Task 1: Do something</name>',
    '  <files>some/file.ts</files>',
    '  <action>Do the thing</action>',
    '  <verify><automated>echo ok</automated></verify>',
    '  <done>Thing is done</done>',
    '</task>', '',
  ].join('\n');
}

describe('#6985 plan frontmatter gates', () => {
  let tmpDir;
  before(() => { tmpDir = createTempProject(); });
  after(() => { cleanup(tmpDir); });

  /** Run both validators on one plan; return each verb's missing-field list. */
  function missingByVerb(content) {
    const file = path.join(tmpDir, 'PLAN.md');
    fs.writeFileSync(file, content);
    const schema = JSON.parse(runGsdTools(['frontmatter', 'validate', file, '--schema', 'plan'], tmpDir).output);
    const structure = JSON.parse(runGsdTools(['verify', 'plan-structure', file], tmpDir).output);
    const prefix = 'Missing required frontmatter field: ';
    return {
      schemaValid: schema.valid,
      structureValid: structure.valid,
      schema: schema.missing,
      structure: structure.errors.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length)),
    };
  }

  test('control: both verbs accept a quick plan without requirements', () => {
    assert.deepStrictEqual(missingByVerb(planWithout(null)), {
      schemaValid: true, structureValid: true, schema: [], structure: [],
    });
  });

  test('both verbs accept a plan with an empty requirements list', () => {
    const content = planWithout(null).replace('---\n', '---\nrequirements: []\n');
    assert.deepStrictEqual(missingByVerb(content), {
      schemaValid: true, structureValid: true, schema: [], structure: [],
    });
  });

  test('the plan-gap-closure schema accepts a plan without requirements', () => {
    const file = path.join(tmpDir, 'PLAN.md');
    fs.writeFileSync(file, planWithout(null).replace('---\n', '---\ngap_closure: true\n'));
    const result = JSON.parse(runGsdTools(['frontmatter', 'validate', file, '--schema', 'plan-gap-closure'], tmpDir).output);
    assert.deepStrictEqual([result.valid, result.missing], [true, []]);
  });

  for (const key of Object.keys(FIELDS)) {
    test(`control: both verbs report ${key} as the missing field when it is removed`, () => {
      assert.deepStrictEqual(missingByVerb(planWithout(key)), {
        schemaValid: false, structureValid: false, schema: [key], structure: [key],
      });
    });
  }

  test('the planner field table matches the gate that enforces each field', () => {
    const start = PLANNER.indexOf('\n## Frontmatter Fields');
    assert.notStrictEqual(start, -1, 'the planner prompt must keep its "Frontmatter Fields" section');
    const table = parseMarkdownTable(PLANNER.slice(start));
    assert.ok(table.ok, `field table must parse: ${table.reason}`);
    const gate = new Map(table.value.rows.map((row) => [row.Field.replaceAll('`', ''), row['Schema-checked']]));

    const schemaChecked = [...gate].filter(([, cell]) => cell === 'Yes').map(([field]) => field);
    assert.deepStrictEqual(schemaChecked.toSorted(), [...PLAN_REQUIRED_FIELDS].toSorted());
    assert.strictEqual(gate.get('requirements'), 'No (plan checker)');
  });
});
