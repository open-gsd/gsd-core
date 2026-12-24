// allow-test-rule: source-text-is-the-product [#7162]
// The plan checker is an agent file: its task-type lists are the deployed contract.
// Parsed lists are compared with the plan reference's "Task types" table.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8').split(/\r?\n/);

// Cells of the first markdown table after the line `marker`, header and divider dropped.
function tableAfter(lines, marker) {
  const at = lines.indexOf(marker);
  assert.ok(at >= 0, `missing "${marker}"`);
  let i = at + 1;
  while (i < lines.length && !lines[i].startsWith('|')) i++;
  const rows = [];
  for (; i < lines.length && lines[i].startsWith('|'); i++) {
    rows.push(lines[i].split('|').slice(1, -1).map((c) => c.trim()));
  }
  return rows.slice(2);
}

const unquote = (s) => s.replace(/`/g, '');
const covers = (list, type) =>
  list.some((t) => (t.endsWith('*') ? type.startsWith(t.slice(0, -1)) : t === type));

const CHECKER = read('agents/gsd-plan-checker.md');
const DOCUMENTED = tableAfter(read('docs/reference/plan-md.md'), '## Task types').map((r) => unquote(r[0]));
const REQUIRED = new Map(
  tableAfter(CHECKER, '**Required by task type:**').map(([type, ...fields]) => [unquote(type), fields]),
);
const checkLine = CHECKER.map((l) => /^\*\*Check:\*\* valid task type \(([^)]*)\)/.exec(l)).find(Boolean);
const CHECK_LINE = checkLine ? checkLine[1].split(',').map((t) => t.trim()) : [];

describe('#7162 plan checker task types match the plan reference', () => {
  test('the reference table yields auto, tracer and a checkpoint type', () => {
    assert.ok(DOCUMENTED.includes('auto'));
    assert.ok(DOCUMENTED.includes('tracer'));
    assert.ok(DOCUMENTED.some((t) => t.startsWith('checkpoint:')));
  });

  test('every documented type is in the required-fields table', () => {
    assert.deepStrictEqual(DOCUMENTED.filter((t) => !covers([...REQUIRED.keys()], t)), []);
  });

  test('every documented type is in the type-check line', () => {
    assert.deepStrictEqual(DOCUMENTED.filter((t) => !covers(CHECK_LINE, t)), []);
  });

  test('tracer requires the same fields as auto', () => {
    assert.ok(REQUIRED.has('auto'), 'no `auto` row in the required-fields table');
    assert.deepStrictEqual(REQUIRED.get('tracer'), REQUIRED.get('auto'));
  });

  test('an unknown type is in neither list', () => {
    assert.equal(covers([...REQUIRED.keys()], 'bogus'), false);
    assert.equal(covers(CHECK_LINE, 'bogus'), false);
  });
});
