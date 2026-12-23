'use strict';

/**
 * #5844: Traceability row-existence READ, independent of the table's columns.
 *
 * Consumers: `phase complete` (ghost REQ-ID check) and `requirements
 * mark-complete` (table_unmatched drift bucket). Both used a no-op write through
 * the Status column to ask "is there a row", which answers "no" for a table that
 * has no Status column.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runNode } = require('./helpers/process-seam.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const markdownTable = require('../gsd-core/bin/lib/markdown-table.cjs');

const doc = (tableLines, eol = '\n') =>
  ['# Requirements', '', '- [ ] **KNOWN-01**: a thing', '', '## Traceability', '', ...tableLines, ''].join(eol);

describe('#5844 traceabilityRowExists', () => {
  const exists = (text, id) => {
    assert.strictEqual(typeof markdownTable.traceabilityRowExists, 'function', 'traceabilityRowExists is exported');
    return markdownTable.traceabilityRowExists(text, id);
  };

  test('finds a row in a table that has no Status column', () => {
    assert.strictEqual(exists(doc(['| Requirement | Phase |', '|---|---|', '| KNOWN-01 | Phase 1 |']), 'KNOWN-01'), true);
  });

  test('finds a row in a table that has a Status column', () => {
    assert.strictEqual(exists(doc(['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | Phase 1 | Pending |']), 'KNOWN-01'), true);
  });

  test('is case-insensitive on the ID', () => {
    assert.strictEqual(exists(doc(['| Requirement | Phase |', '|---|---|', '| known-01 | Phase 1 |']), 'KNOWN-01'), true);
  });

  test('keys on the requirement-ID column, wherever it sits (#6651)', () => {
    const table = ['| Phase | Requirement |', '|---|---|', '| Phase 1 | KNOWN-01 |'];
    assert.strictEqual(exists(doc(table), 'KNOWN-01'), true);
    assert.strictEqual(exists(doc(table), 'Phase 1'), false);
  });

  test('under an explicit Traceability heading the first table without a Status column is read on its first column, as before #6651 (#6651 r17 T1)', () => {
    assert.strictEqual(exists(doc(['| Item | Owner |', '|---|---|', '| KNOWN-01 | ops |']), 'KNOWN-01'), true);
    assert.strictEqual(exists(doc(['| Feature | Phase |', '|---|---|', '| KNOWN-01 | 1 |']), 'KNOWN-01'), true);
    assert.strictEqual(exists(doc(['| Feature | Ref |', '|---|---|', '| Login works | REQ-02 |']), 'REQ-02'), false);
  });

  test('a checkbox requirement inside fenced code or an HTML comment does not admit a generic-header table beside a tier-1 table (#6651 r18)', () => {
    const tables = [
      '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-01 | 1 | Pending |', '',
      '| ID | Risk | Status |', '|---|---|---|', '| R-1 | outage | Blocked |', '',
    ];
    const boxes = {
      fenced: ['```markdown', '- [ ] **R-1**: example', '```'],
      commented: ['<!--', '- [ ] **R-1**: example', '-->'],
      real: ['- [ ] **R-1**: a real requirement'],
    };
    for (const [name, lines] of Object.entries(boxes)) {
      const text = ['# Requirements', '', '- [ ] **REQ-01**: x', '', ...lines, '', '## Traceability', '', ...tables].join('\n');
      const write = markdownTable.updateTraceabilityCell(text, (row) => (Object.values(row)[0] ?? '').trim() === 'R-1', 'Status', ' Complete ');
      const expected = name === 'real';
      assert.strictEqual(exists(text, 'R-1'), expected, `${name}: traceabilityRowExists`);
      assert.strictEqual(write.ok, expected, `${name}: updateTraceabilityCell`);
    }
  });

  test('under an explicit Traceability heading, a Status table with no requirement-ID header binds on the column whose cells score highest as requirement IDs, here the first (#6651)', () => {
    const table = ['| Feature | Phase | Status |', '|---|---|---|', '| KNOWN-01 | Phase 1 | Pending |'];
    assert.strictEqual(exists(doc(table), 'KNOWN-01'), true);
    const write = markdownTable.updateTraceabilityCell(
      doc(table), (row) => (Object.values(row)[0] ?? '').trim() === 'KNOWN-01', 'Status', ' Complete ',
    );
    assert.strictEqual(write.ok, true);
    assert.match(write.value, /\| KNOWN-01 \| Phase 1 \| Complete \|/);
  });

  test('hasRequirementTable follows the same scope: a bare ID table binds only with a Status column and a checkbox requirement, or under the heading (#6651)', () => {
    const decisions = ['# Requirements', '', '## Decisions', '', '| ID | Decision |', '|---|---|', '| D-1 | use X |', ''].join('\n');
    assert.strictEqual(markdownTable.hasRequirementTable(decisions), false);
    // #6651 r10: outside the heading a generic header is evidence only when an ID cell names a checkbox requirement.
    const idStatus = ['# Requirements', '', '| ID | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', ''];
    assert.strictEqual(markdownTable.hasRequirementTable(idStatus.join('\n')), false);
    assert.strictEqual(markdownTable.hasRequirementTable(['- [ ] **KNOWN-01**: a thing', '', ...idStatus].join('\n')), true);
    const unnamedUnderHeading = doc(['| Feature | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |']);
    assert.strictEqual(markdownTable.hasRequirementTable(unnamedUnderHeading), true);
    const unnamedNoHeading = ['# Requirements', '', '| Feature | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', ''].join('\n');
    assert.strictEqual(markdownTable.hasRequirementTable(unnamedNoHeading), false);
  });

  test('a fenced example table is not a row (#6651)', () => {
    const text = ['# Requirements', '', '```markdown', '| Requirement | Phase |', '|---|---|', '| KNOWN-01 | Phase 1 |', '```', ''].join('\n');
    assert.strictEqual(exists(text, 'KNOWN-01'), false);
  });

  test('the write probe binds past a summary table and a fenced example to the requirement table (#6651)', () => {
    const text = doc([
      '| Phase | Count | Status |', '|---|---|---|', '| 1 | 2 | Active |', '',
      '```', '| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 9 | Blocked |', '```', '',
      '| Phase | Requirement | Status |', '|---|---|---|', '| 1 | KNOWN-01 | Pending |',
    ]);
    // #6651 r29: `match` reads the ID from its third argument, never by key position.
    const write = markdownTable.updateTraceabilityCell(
      text, (_row, _index, idCell) => idCell.trim() === 'KNOWN-01', 'Status', ' Complete ',
    );
    assert.strictEqual(write.ok, true);
    assert.match(write.value, /\| 1 \| KNOWN-01 \| Complete \|/);
    assert.match(write.value, /\| KNOWN-01 \| 9 \| Blocked \|/);
    assert.match(write.value, /\| 1 \| 2 \| Active \|/);
  });

  const risks = ['## Risks', '', '| ID | Risk | Status |', '|---|---|---|', '| R-1 | outage | Open |', ''];
  const real = (status) => ['| Requirement | Phase | Status |', '|---|---|---|', `| KNOWN-01 | 1 | ${status} |`];
  const writeStatus = (text) => markdownTable.updateTraceabilityCell(
    text, (row) => (Object.values(row)[0] ?? '').trim() === 'KNOWN-01', 'Status', ' Complete ',
  );

  test('a headingless `ID` risk register with a Status column above the real table does not bind (#6651 H1)', () => {
    const text = ['# Requirements', '', ...risks, '## Coverage', '', ...real('Pending'), ''].join('\n');
    const write = writeStatus(text);
    assert.strictEqual(write.ok, true);
    assert.match(write.value, /\| KNOWN-01 \| 1 \| Complete \|/);
    assert.match(write.value, /\| R-1 \| outage \| Open \|/);
    assert.strictEqual(exists(text, 'KNOWN-01'), true);
    assert.strictEqual(exists(text, 'R-1'), false);
  });

  test('a `Req` risk register above the real table does not bind (#6651 H10)', () => {
    const text = ['# Requirements', '', '## Risks', '', '| Req | Risk | Status |', '|---|---|---|', '| REQ-09 | outage | Open |', '', ...real('Pending'), ''].join('\n');
    assert.match(writeStatus(text).value, /\| KNOWN-01 \| 1 \| Complete \|/);
    assert.strictEqual(exists(text, 'REQ-09'), false);
  });

  test('under the Traceability heading an `ID` table with Status above the real table does not bind (#6651 H6)', () => {
    const text = ['# Requirements', '', '## Traceability', '', '| ID | Area | Status |', '|---|---|---|', '| A-1 | ui | Open |', '', ...real('Pending'), ''].join('\n');
    const write = writeStatus(text);
    assert.match(write.value, /\| KNOWN-01 \| 1 \| Complete \|/);
    assert.match(write.value, /\| A-1 \| ui \| Open \|/);
    assert.strictEqual(exists(text, 'A-1'), false);
  });

  test('with only generic `ID` tables the first one still binds (#6651)', () => {
    const text = ['# Requirements', '', '| ID | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', ''].join('\n');
    assert.match(writeStatus(text).value, /\| KNOWN-01 \| 1 \| Complete \|/);
    assert.strictEqual(exists(text, 'KNOWN-01'), true);
  });

  test('the Status write binds the Status table, while the existence read still finds the row of an earlier table without Status (#6651 H4, H5)', () => {
    const catalog = ['| Requirement | Description |', '|---|---|', '| KNOWN-01 | x |', ''];
    const statusTable = ['| Requirement | Phase | Status |', '|---|---|---|', '| OTHER-01 | 1 | Pending |'];
    const headingless = ['# Requirements', '', ...catalog, ...statusTable, ''].join('\n');
    const headed = ['# Requirements', '', '## Traceability', '', '| ID | Note |', '|---|---|', '| KNOWN-01 | see below |', '', ...statusTable, ''].join('\n');
    for (const text of [headingless, headed]) {
      assert.strictEqual(writeStatus(text).ok, false);
      assert.strictEqual(exists(text, 'KNOWN-01'), true);
      assert.strictEqual(exists(text, 'OTHER-01'), true);
    }
  });

  test('an ID absent from every row is not found', () => {
    assert.strictEqual(exists(doc(['| Requirement | Phase |', '|---|---|', '| OTHER-01 | Phase 1 |']), 'KNOWN-01'), false);
  });

  test('a matching first cell in a table OUTSIDE the Traceability section is not a row', () => {
    const text = [
      '# Requirements', '', '## Phase map', '', '| Requirement | Phase |', '|---|---|', '| KNOWN-01 | Phase 1 |', '',
      '## Traceability', '', '| Requirement | Phase |', '|---|---|', '| OTHER-01 | Phase 1 |', '',
    ].join('\n');
    assert.strictEqual(exists(text, 'KNOWN-01'), false);
    assert.strictEqual(exists(text, 'OTHER-01'), true);
  });

  test('with no Traceability heading only the FIRST table counts (parity with updateTraceabilityCell)', () => {
    const text = [
      '# Requirements', '', '| Requirement | Phase |', '|---|---|', '| FIRST-01 | Phase 1 |', '', 'prose', '',
      '| Requirement | Phase |', '|---|---|', '| SECOND-01 | Phase 2 |', '',
    ].join('\n');
    assert.strictEqual(exists(text, 'FIRST-01'), true);
    assert.strictEqual(exists(text, 'SECOND-01'), false);
  });

  test('parity: agrees with the Status-column write probe on every Status table', () => {
    const idArb = fc.stringMatching(/^[A-Z]{2,6}-[0-9]{2}$/);
    fc.assert(
      fc.property(idArb, idArb, fc.boolean(), (id, other, withHeading) => {
        const rows = ['| Requirement | Phase | Status |', '|---|---|---|', `| ${id} | Phase 1 | Pending |`];
        const text = withHeading ? doc(rows) : rows.join('\n') + '\n';
        for (const probe of [id, other]) {
          const writeProbe = markdownTable.updateTraceabilityCell(
            text, (row) => (Object.values(row)[0] ?? '').trim().toLowerCase() === probe.toLowerCase(), 'Status', (c) => c,
          ).ok;
          assert.strictEqual(markdownTable.traceabilityRowExists(text, probe), writeProbe);
        }
      }),
    );
  });

  test('a document with no table is not found', () => {
    assert.strictEqual(exists('# Requirements\n\n- [ ] **KNOWN-01**: x\n', 'KNOWN-01'), false);
  });

  test('CRLF line endings do not change the answer', () => {
    assert.strictEqual(exists(doc(['| Requirement | Phase |', '|---|---|', '| KNOWN-01 | Phase 1 |'], '\r\n'), 'KNOWN-01'), true);
  });

  test('property: a row written under any column set is found, and an absent id is not', () => {
    const idArb = fc.stringMatching(/^[A-Z]{2,6}-[0-9]{2}$/);
    const columnArb = fc.uniqueArray(fc.constantFrom('Phase', 'Status', 'Notes', 'Owner'), { minLength: 0, maxLength: 4 });
    const eolArb = fc.constantFrom('\n', '\r\n');
    fc.assert(
      fc.property(idArb, idArb, columnArb, eolArb, fc.boolean(), (id, other, extra, eol, lower) => {
        fc.pre(id.toLowerCase() !== other.toLowerCase());
        const cols = ['Requirement', ...extra];
        const rowFirst = lower ? id.toLowerCase() : id;
        const text = doc(
          [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, `| ${[rowFirst, ...extra.map(() => 'x')].join(' | ')} |`],
          eol,
        );
        assert.strictEqual(markdownTable.traceabilityRowExists(text, id), true);
        assert.strictEqual(markdownTable.traceabilityRowExists(text, other), false);
      }),
    );
  });
});

describe('#5844 requirements mark-complete on a Status-less Traceability table', () => {
  let tmp;
  beforeEach(() => { tmp = createTempProject('gsd-5844-mc-'); });
  afterEach(() => { cleanup(tmp); });

  const markComplete = (tableLines) => {
    fs.writeFileSync(path.join(tmp, '.planning', 'REQUIREMENTS.md'), doc(tableLines));
    const result = runGsdTools(['requirements', 'mark-complete', 'KNOWN-01'], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    return JSON.parse(result.output);
  };

  test('a row that exists without a Status column is not reported as table_unmatched', () => {
    const out = markComplete(['| Requirement | Phase |', '|---|---|', '| KNOWN-01 | Phase 1 |']);
    assert.deepStrictEqual(out.table_unmatched, []);
    assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
  });

  test('an ID with no row at all is still reported as table_unmatched', () => {
    const out = markComplete(['| Requirement | Phase |', '|---|---|', '| OTHER-01 | Phase 1 |']);
    assert.deepStrictEqual(out.table_unmatched, ['KNOWN-01']);
  });

  test('a risk register above the real table that reads Blocked refuses the checkbox flip and names status_refused (#6651 H1b)', () => {
    fs.writeFileSync(path.join(tmp, '.planning', 'REQUIREMENTS.md'), [
      '# Requirements', '', '- [ ] **KNOWN-01**: a thing', '', '## Risks', '', '| ID | Risk | Status |', '|---|---|---|', '| R-1 | outage | Open |', '',
      '## Coverage', '', '| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Blocked |', '',
    ].join('\n'));
    const result = runGsdTools(['requirements', 'mark-complete', 'KNOWN-01'], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.marked_complete, []);
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
    assert.match(fs.readFileSync(path.join(tmp, '.planning', 'REQUIREMENTS.md'), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
  });

  test('a Status table is unchanged: the row flips to Complete', () => {
    const out = markComplete(['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | Phase 1 | Pending |']);
    assert.deepStrictEqual(out.table_unmatched, []);
    assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
    assert.match(fs.readFileSync(path.join(tmp, '.planning', 'REQUIREMENTS.md'), 'utf-8'), /\| KNOWN-01 \| Phase 1 \| Complete \|/);
  });
});

describe('#6651 table binding: ID shape, unheaded fallback, Status-less requirement table, HTML comments', () => {
  let tmp;
  beforeEach(() => { tmp = createTempProject('gsd-6651-bind-'); });
  afterEach(() => { cleanup(tmp); });

  const body = (lines, mark = ' ') => ['# Requirements', '', `- [${mark}] **KNOWN-01**: a thing`, '', ...lines, ''].join('\n');
  const headed = (lines, mark) => body(['## Traceability', '', ...lines], mark);
  const reqPath = () => path.join(tmp, '.planning', 'REQUIREMENTS.md');
  const run = (text) => {
    fs.writeFileSync(reqPath(), text);
    const result = runGsdTools(['requirements', 'mark-complete', 'KNOWN-01'], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    return JSON.parse(result.output);
  };
  // #6651 r29: `match` reads the ID from its third argument, never by key position.
  const writeStatus = (text) => markdownTable.updateTraceabilityCell(
    text, (_row, _index, idCell) => idCell.trim() === 'KNOWN-01', 'Status', ' Complete ',
  );
  const descTable = (status) => ['| ID | Requirement | Phase | Status |', '|---|---|---|---|', `| KNOWN-01 | Users can log in | 1 | ${status} |`];

  for (const [label, wrap] of [['headed', headed], ['unheaded', body]]) {
    test(`${label}: an ID column before a Requirement description column binds the ID, not the description (#6651 A2)`, () => {
      const text = wrap(descTable('Pending'));
      const write = writeStatus(text);
      assert.strictEqual(write.ok, true);
      assert.match(write.value, /\| KNOWN-01 \| Users can log in \| 1 \| Complete \|/);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'Users can log in'), false);
      const out = run(text);
      assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(out.write_set_complete, true);
    });

    test(`${label}: a Blocked row in an ID + Requirement-description table is status_refused and the checkbox stays (#6651 A2c)`, () => {
      const out = run(wrap(descTable('Blocked')));
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
    });
  }

  test('a Requirement column of ID-shaped cells still wins over an ID column of row numbers (#6651 A2)', () => {
    const text = body(['| ID | Requirement | Status |', '|---|---|---|', '| 1 | KNOWN-01 | Pending |']);
    assert.match(writeStatus(text).value, /\| 1 \| KNOWN-01 \| Complete \|/);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
  });

  for (const [label, wrap] of [['headed', headed], ['unheaded', body]]) {
    test(`${label}: a \`#\` column of requirement IDs outscores an \`ID\` column of row numbers (#6651 weak header competes)`, () => {
      const text = wrap(['| # | ID | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |']);
      const write = writeStatus(text);
      assert.strictEqual(write.ok, true);
      assert.match(write.value, /\| KNOWN-01 \| 1 \| Complete \|/);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
    });
  }

  // Ranking: real IDs outrank any count of row numbers; ties go to the ID-naming header, then Requirement, then #/Key, then unnamed (#6651 r22).
  const idRankingTables = [
    ['`#` + `ID`, one real ID among placeholders and row numbers', ['| # | ID | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', '| TBD | 2 | Pending |', '| TBD | 3 | Pending |'], /\| KNOWN-01 \| 1 \| Complete \|/],
    ['`Requirement` + `ID`, one real ID among placeholders and row numbers', ['| Requirement | ID | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', '| TBD | 2 | Pending |', '| TBD | 3 | Pending |'], /\| KNOWN-01 \| 1 \| Complete \|/],
    ['`Key` + `ID`, one real ID among a dash and row numbers', ['| Key | ID | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', '| — | 2 | Pending |'], /\| KNOWN-01 \| 1 \| Complete \|/],
    ['unheaded `#` of row numbers beside `Key` of IDs', ['| # | Key | Status |', '|---|---|---|', '| 1 | KNOWN-01 | Pending |'], /\| 1 \| KNOWN-01 \| Complete \|/],
    ['an unnamed first column of IDs beside `ID` of placeholders', ['|  | ID | Status |', '|---|---|---|', '| KNOWN-01 | x | Pending |'], /\| KNOWN-01 \| x \| Complete \|/],
  ];
  for (const [label, wrap] of [['headed', headed], ['unheaded', body]]) {
    for (const [what, table, written] of idRankingTables) {
      test(`${label}: ${what} binds the real ID column (#6651 r22)`, () => {
        const text = wrap(table);
        const write = writeStatus(text);
        assert.strictEqual(write.ok, true, write.reason);
        assert.match(write.value, written);
        assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
        const out = run(text);
        assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
        assert.strictEqual(out.write_set_complete, true);
      });
    }
  }

  for (const header of ['Requirement-ID', 'Req #', '#', 'Key']) {
    test(`unheaded \`${header}\` table: hasRequirementTable, the row flips, a Blocked row is status_refused (#6651 A4)`, () => {
      const table = (status) => [`| ${header} | Phase | Status |`, '|---|---|---|', `| KNOWN-01 | 1 | ${status} |`];
      assert.strictEqual(markdownTable.hasRequirementTable(body(table('Pending'))), true);
      assert.strictEqual(markdownTable.traceabilityRowExists(body(table('Pending')), 'KNOWN-01'), true);
      const ok = run(body(table('Pending')));
      assert.deepStrictEqual(ok.marked_complete, ['KNOWN-01']);
      assert.strictEqual(ok.write_set_complete, true);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /\| KNOWN-01 \| 1 \| Complete \|/);
      const refused = run(body(table('Blocked')));
      assert.deepStrictEqual(refused.marked_complete, []);
      assert.deepStrictEqual(refused.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
    });
  }

  test('an unheaded table with no named ID column and no Status column still does not bind (#6651)', () => {
    assert.strictEqual(markdownTable.hasRequirementTable(body(['| Feature | Reason |', '|---|---|', '| KNOWN-01 | x |'])), false);
  });

  const noStatusThenRegister = ['| Requirement | Phase |', '|---|---|', '| KNOWN-01 | 1 |', '', '| ID | Area | Status |', '|---|---|---|', '| A-1 | ui | Open |'];

  test('a Status-less Requirement table no longer outranks a later ID + Status register: the Status table binds the write, and the Status-less row is still found (#6651 A6, r7)', () => {
    const text = headed(noStatusThenRegister);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'A-1'), true);
    const write = writeStatus(text);
    assert.strictEqual(write.ok, false);
    assert.match(write.reason, /no matching row/);
    assert.strictEqual(markdownTable.hasRequirementTable(text), true);
  });

  // The Status table binds the write, but a Status-less catalog is still consulted after
  // the Status tables (#5844 row-existence rule), so KNOWN-01 has a row: the checkbox-only
  // reconcile is not table_unmatched, and a checked box is already_complete.
  test('that layout finds the Status-less row: unchecked flips the checkbox, checked is already_complete, neither is table_unmatched (#6651 A6, A6b, r9)', () => {
    const open = run(headed(noStatusThenRegister));
    assert.deepStrictEqual(open.table_unmatched, []);
    assert.deepStrictEqual(open.marked_complete, ['KNOWN-01']);
    const checked = run(headed(noStatusThenRegister, 'x'));
    assert.deepStrictEqual(checked.table_unmatched, []);
    assert.deepStrictEqual(checked.already_complete, ['KNOWN-01']);
  });

  for (const [label, table] of [
    ['an `ID` header (A3b)', ['| ID | Phase |', '|---|---|', '| KNOWN-01 | 1 |']],
    ['a `Requirement` header (A6c)', ['| Requirement | Phase |', '|---|---|', '| KNOWN-01 | 1 |']],
  ]) {
    test(`a checked checkbox with a row in a Status-less table (${label}) is already_complete, in no other bucket (#6651)`, () => {
      const out = run(headed(table, 'x'));
      assert.deepStrictEqual(out.already_complete, ['KNOWN-01']);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.table_unmatched, []);
    });
  }

  test('a table inside an HTML comment is skipped like fenced code: the real table binds (#6651 A5)', () => {
    const commented = ['<!--', '| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Blocked |', '-->', ''];
    const real = ['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |'];
    for (const wrap of [headed, body]) {
      const text = wrap([...commented, ...real]);
      assert.match(writeStatus(text).value, /<!--\n\| Requirement \| Phase \| Status \|\n\|---\|---\|---\|\n\| KNOWN-01 \| 1 \| Blocked \|\n-->[\s\S]*\| KNOWN-01 \| 1 \| Complete \|/);
    }
    const out = run(headed([...commented, ...real]));
    assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
    assert.deepStrictEqual(out.status_refused, []);
  });

  test('a one-line HTML comment and a fenced comment marker do not hide the table below (#6651 A5)', () => {
    const real = ['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |'];
    const text = body(['<!-- note -->', '', '```', '<!--', '```', '', ...real]);
    assert.match(writeStatus(text).value, /\| KNOWN-01 \| 1 \| Complete \|/);
  });

  // r7 finding 1: the ID column is the named column with the most ID-shaped cells, not the
  // only one whose every cell is ID-shaped.
  const idDesc = (...extra) => ['| ID | Requirement | Phase | Status |', '|---|---|---|---|', '| KNOWN-01 | Users can log in | 1 | Pending |', ...extra];
  const placeholders = [
    ['a TBD row', '| TBD | Export data | 2 | Pending |'],
    ['a [REQ-ID] placeholder row', '| [REQ-ID] | [description] | Phase [N] | Pending |'],
    ['a dash row', '| — | (none) | — | — |'],
    ['a repeated delimiter row', '|---|---|---|---|'],
  ];
  for (const [label, row] of placeholders) {
    for (const [wrapLabel, wrap] of [['headed', headed], ['unheaded', body]]) {
      test(`${wrapLabel}: ${label} in an ID + Requirement table does not move the ID column onto the description (#6651 r7)`, () => {
        const text = wrap(idDesc(row));
        assert.match(writeStatus(text).value, /\| KNOWN-01 \| Users can log in \| 1 \| Complete \|/);
        assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
        const out = run(text);
        assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
        assert.deepStrictEqual(out.table_unmatched, []);
        assert.strictEqual(out.write_set_complete, true);
        assert.match(fs.readFileSync(reqPath(), 'utf-8'), /\| KNOWN-01 \| Users can log in \| 1 \| Complete \|/);
      });
    }
  }

  test(`${placeholders[2][0]} beside a Blocked row: the row is status_refused and the checkbox stays (#6651 r7 B4d)`, () => {
    const out = run(headed(['| ID | Requirement | Phase | Status |', '|---|---|---|---|', '| KNOWN-01 | Users can log in | 1 | Blocked |', placeholders[2][1]]));
    assert.deepStrictEqual(out.marked_complete, []);
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
    assert.deepStrictEqual(out.table_unmatched, []);
    assert.match(fs.readFileSync(reqPath(), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
  });

  test('a Requirement column holding IDs ties an ID column on description digits: the ID-named header wins (#6651 r7 B4e)', () => {
    const text = headed(['| Requirement | ID | Phase | Status |', '|---|---|---|---|', '| OAuth2 | KNOWN-01 | 1 | Pending |']);
    assert.match(writeStatus(text).value, /\| OAuth2 \| KNOWN-01 \| 1 \| Complete \|/);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'OAuth2'), false);
  });

  test('property: any run of placeholder rows keeps the ID column on the ID cells (#6651 r7)', () => {
    const rowArb = fc.constantFrom(...placeholders.map(([, r]) => r));
    fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 6 }), fc.nat({ max: 6 }), (rows, at) => {
        const lines = [...rows];
        lines.splice(Math.min(at, lines.length), 0, '| KNOWN-01 | Users can log in | 1 | Pending |');
        const text = headed(['| ID | Requirement | Phase | Status |', '|---|---|---|---|', ...lines]);
        assert.match(writeStatus(text).value, /\| KNOWN-01 \| Users can log in \| 1 \| Complete \|/);
        assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
      }),
    );
  });

  // r7 finding 2: each ID binds the first ranked table whose ID column holds it, so a
  // Status-less catalog above the table that has the row cannot take the write away.
  const catalog = ['| Requirement | Description |', '|---|---|', '| KNOWN-01 | Users can log in |', ''];
  const idStatus = (status) => ['| ID | Phase | Status |', '|---|---|---|', `| KNOWN-01 | 1 | ${status} |`];
  for (const [wrapLabel, wrap] of [['headed', headed], ['unheaded', body]]) {
    test(`${wrapLabel}: a Requirement + Description catalog above an ID + Status table does not block the Status write (#6651 r7 B1)`, () => {
      const text = wrap([...catalog, ...idStatus('Pending')]);
      assert.match(writeStatus(text).value, /\| KNOWN-01 \| 1 \| Complete \|/);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
      const out = run(text);
      assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(out.write_set_complete, true);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /\| KNOWN-01 \| 1 \| Complete \|/);
    });

    test(`${wrapLabel}: a checked checkbox with a Pending row below the catalog still completes the row (#6651 r7 B1b)`, () => {
      const out = run(wrap([...catalog, ...idStatus('Pending')], 'x'));
      assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /\| KNOWN-01 \| 1 \| Complete \|/);
    });

    test(`${wrapLabel}: a Blocked row below the catalog is status_refused, the checkbox stays, and it is not a row "without Status" (#6651 r7 B1c)`, () => {
      const out = run(wrap([...catalog, ...idStatus('Blocked')]));
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.already_complete, []);
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
      assert.match(fs.readFileSync(reqPath(), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
    });

    test(`${wrapLabel}: a checked checkbox over a Blocked row below the catalog is status_refused, never already_complete (#6651 r7 B1c)`, () => {
      const out = run(wrap([...catalog, ...idStatus('Blocked')], 'x'));
      assert.deepStrictEqual(out.already_complete, []);
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
    });
  }

  test('a later ID + Status register does not take the write for an ID the earlier requirement table holds (#6651 r7)', () => {
    const text = headed([
      '| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |', '',
      '| ID | Area | Status |', '|---|---|---|', '| KNOWN-01 | ui | Open |',
    ]);
    const write = writeStatus(text);
    assert.match(write.value, /\| KNOWN-01 \| 1 \| Complete \|/);
    assert.match(write.value, /\| KNOWN-01 \| ui \| Open \|/);
  });

  // r7 finding 3: only a line that STARTS with `<!--` opens a comment.
  test('an unclosed `<!--` quoted in prose, a table cell or inline code does not hide the tables below (#6651 r7 B2d)', () => {
    const real = ['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |'];
    for (const prefix of [
      ['Note: write <!-- to start a comment.', ''],
      ['Use `<!--` to open one.', ''],
      ['| Feature | Reason |', '|---|---|', '| x | uses <!-- literal |', ''],
    ]) {
      for (const wrap of [headed, body]) {
        const text = wrap([...prefix, ...real]);
        assert.match(writeStatus(text).value, /\| KNOWN-01 \| 1 \| Complete \|/);
        const out = run(text);
        assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
        assert.deepStrictEqual(out.table_unmatched, []);
        assert.match(fs.readFileSync(reqPath(), 'utf-8'), /\| KNOWN-01 \| 1 \| Complete \|/);
      }
    }
  });

  test('a comment that starts a line still hides the tables up to its close, a close mid-line ends it (#6651 r7 B2)', () => {
    const real = ['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |'];
    const text = body(['  <!--', 'old notes', '| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Blocked |', 'end -->', '', ...real]);
    const write = writeStatus(text);
    assert.match(write.value, /\| KNOWN-01 \| 1 \| Blocked \|/);
    assert.match(write.value, /\| KNOWN-01 \| 1 \| Complete \|/);
  });

  // r7 finding 4: one cell normalisation for the column pick, the row matchers and the existence read.
  test('requirementIdMatches strips emphasis and code marks, ignores case, and compares whole IDs (#6651 r7 B5d)', () => {
    assert.strictEqual(markdownTable.requirementIdMatches('**KNOWN-01**', 'known-01'), true);
    assert.strictEqual(markdownTable.requirementIdMatches('`KNOWN-01`', 'KNOWN-01'), true);
    assert.strictEqual(markdownTable.requirementIdMatches(' _KNOWN-01_ ', 'KNOWN-01'), true);
    assert.strictEqual(markdownTable.requirementIdMatches('KNOWN-011', 'KNOWN-01'), false);
    assert.strictEqual(markdownTable.requirementIdMatches('', 'KNOWN-01'), false);
  });

  for (const cell of ['**KNOWN-01**', '`KNOWN-01`']) {
    test(`a ${cell} ID cell binds and matches: the row completes and is found (#6651 r7 B5d)`, () => {
      const text = headed(['| Requirement | Phase | Status |', '|---|---|---|', `| ${cell} | 1 | Pending |`]);
      const write = markdownTable.updateTraceabilityCell(
        text, (row) => markdownTable.requirementIdMatches(Object.values(row)[0] ?? '', 'KNOWN-01'), 'Status', ' Complete ',
      );
      assert.strictEqual(write.ok, true);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
      const out = run(text);
      assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(out.write_set_complete, true);
      const after = fs.readFileSync(reqPath(), 'utf-8');
      assert.ok(after.includes(`| ${cell} | 1 | Complete |`), after);
    });
  }

  // r7 finding 5: tier 3 (any Status table, ID in the column whose cells score highest as requirement IDs, the first column on a tie) needs the Traceability heading.
  for (const table of [
    ['| Item | Owner | Status |', '|---|---|---|', '| KNOWN-01 | ops | Open |'],
    ['| Ref | Status |', '|---|---|', '| KNOWN-01 | Superseded |'],
  ]) {
    test(`unheaded ${table[0]}: no requirement table, so no status_refused and the table is untouched (#6651 r7 P2, P9)`, () => {
      assert.strictEqual(markdownTable.hasRequirementTable(body(table)), false);
      assert.strictEqual(markdownTable.traceabilityRowExists(body(table), 'KNOWN-01'), false);
      assert.strictEqual(writeStatus(body(table)).ok, false);
      const out = run(body(table));
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.marked_complete, ['KNOWN-01']);
      const after = fs.readFileSync(reqPath(), 'utf-8');
      assert.ok(after.includes(table[2]), after);
    });

    test(`headed ${table[0]}: the Traceability heading binds it on the column whose cells score highest as requirement IDs, here the first (#6651 r7)`, () => {
      assert.strictEqual(markdownTable.hasRequirementTable(headed(table)), true);
      assert.strictEqual(markdownTable.traceabilityRowExists(headed(table), 'KNOWN-01'), true);
    });
  }

  // r7 finding 7: a headed table with an ID column but no row for the ID is table_unmatched, not already_complete.
  test('a checked checkbox with no row in a headed Status-less ID table is table_unmatched (#6651 r7 A3)', () => {
    const out = run(headed(['| ID | Phase |', '|---|---|', '| OTHER-01 | 1 |'], 'x'));
    assert.deepStrictEqual(out.table_unmatched, ['KNOWN-01']);
    assert.deepStrictEqual(out.already_complete, []);
  });

  // r7 finding 6: reads and writes answer for the text they are given, never for an earlier one.
  test('alternating reads and writes over different texts always answer for the text given (#6651 r7)', () => {
    const a = headed(['| Requirement | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Pending |']);
    const b = headed(['| Requirement | Phase | Status |', '|---|---|---|', '| OTHER-01 | 1 | Pending |']);
    for (const text of [a, b, a, b]) {
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), text === a);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'OTHER-01'), text === b);
    }
    const written = writeStatus(a);
    assert.strictEqual(written.ok, true);
    assert.strictEqual(writeStatus(a).value, written.value);
    assert.strictEqual(writeStatus(written.value).ok, true);
    assert.strictEqual(markdownTable.traceabilityRowExists(written.value, 'KNOWN-01'), true);
  });

  test('a 150-ID batch completes every row in one run (#6651 r7 batch)', () => {
    const ids = Array.from({ length: 150 }, (_, i) => `KNOWN-${String(i + 1).padStart(3, '0')}`);
    fs.writeFileSync(reqPath(), [
      '# Requirements', '', ...ids.map((id) => `- [ ] **${id}**: x`), '', '## Traceability', '',
      '| Requirement | Phase | Status |', '|---|---|---|', ...ids.map((id) => `| ${id} | 1 | Pending |`), '',
    ].join('\n'));
    const result = runGsdTools(['requirements', 'mark-complete', ...ids], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.marked_complete.length, 150);
    assert.deepStrictEqual(out.table_unmatched, []);
    assert.strictEqual(fs.readFileSync(reqPath(), 'utf-8').split('| Complete |').length - 1, 150);
  });

  // r10 finding 1: only the FIRST Status-less requirement table is consulted, also after a Status table.
  test('with no Traceability heading only the first Status-less table is read, beside a Status table that misses the ID (#6651 r10)', () => {
    const text = body([
      '| ID | Phase | Status |', '|---|---|---|', '| OTHER-01 | 1 | Pending |', '',
      '| Requirement | Phase |', '|---|---|', '| FIRST-01 | 1 |', '',
      '| Requirement | Phase |', '|---|---|', '| SECOND-01 | 2 |',
    ]);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'FIRST-01'), true);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'SECOND-01'), false);
  });

  // r10 finding 2: a generic-header table with a Status column is a requirement table only with requirement evidence.
  const registers = [
    ['`Key | Decision | Status` decisions', ['| Key | Decision | Status |', '|---|---|---|', '| D-01 | Use PG | Accepted |']],
    ['`ID | Risk | Status` risks', ['| ID | Risk | Status |', '|---|---|---|', '| R-01 | Vendor lock | Open |']],
    ['`# | Question | Status` questions', ['| # | Question | Status |', '|---|---|---|', '| Q1 | Which DB? | Open |']],
  ];
  for (const [label, table] of registers) {
    test(`unheaded ${label} register and no requirement table: hasRequirementTable is false and the buckets are the pre-#6651 ones (#6651 r10 N1-N3)`, () => {
      assert.strictEqual(markdownTable.hasRequirementTable(body(table)), false);
      const open = run(body(table));
      assert.deepStrictEqual(open.marked_complete, ['KNOWN-01']);
      assert.deepStrictEqual(open.table_unmatched, []);
      assert.deepStrictEqual(open.status_refused, []);
      assert.strictEqual(open.write_set_complete, true);
      const done = run(body(table, 'x'));
      assert.deepStrictEqual(done.already_complete, ['KNOWN-01']);
      assert.deepStrictEqual(done.marked_complete, []);
      assert.deepStrictEqual(done.table_unmatched, []);
      assert.deepStrictEqual(done.status_refused, []);
    });

    test(`headed ${label} register: the Traceability heading is the evidence, so it is a requirement table (#6651 r10)`, () => {
      assert.strictEqual(markdownTable.hasRequirementTable(headed(table)), true);
    });
  }

  test('a generic-header Status table whose ID cell names a checkbox requirement is a requirement table: a checked ID it lacks is table_unmatched (#6651 r10 K5)', () => {
    const text = [
      '# Requirements', '', '- [x] **REQ-02**: x', '- [x] **REQ-03**: y', '',
      '| ID | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Pending |', '',
    ].join('\n');
    assert.strictEqual(markdownTable.hasRequirementTable(text), true);
    fs.writeFileSync(reqPath(), text);
    const result = runGsdTools(['requirements', 'mark-complete', 'REQ-03'], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.table_unmatched, ['REQ-03']);
    assert.deepStrictEqual(out.already_complete, []);
  });

  test('a decisions table above the ID + Status table does not take the write: Blocked is status_refused, the checkbox stays (#6651 r10 K3)', () => {
    const out = run(body([
      '| Key | Decision | Status |', '|---|---|---|', '| D-01 | Use PG | Accepted |', '',
      '| ID | Phase | Status |', '|---|---|---|', '| KNOWN-01 | 1 | Blocked |',
    ]));
    assert.deepStrictEqual(out.marked_complete, []);
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'KNOWN-01', status: 'Blocked' }]);
    assert.match(fs.readFileSync(reqPath(), 'utf-8'), /- \[ \] \*\*KNOWN-01\*\*/);
  });

  test('a `#` question table colliding on a numeric ID does not take the write: the ID table does (#6651 r10 K4)', () => {
    fs.writeFileSync(reqPath(), [
      '# Requirements', '', '- [ ] **1**: x', '',
      '| # | Question | Status |', '|---|---|---|', '| 1 | Which DB? | Pending |', '',
      '| ID | Phase | Status |', '|---|---|---|', '| 1 | 1 | Pending |', '',
    ].join('\n'));
    const result = runGsdTools(['requirements', 'mark-complete', '1'], tmp);
    assert.ok(result.success, `mark-complete failed: ${result.error}`);
    assert.deepStrictEqual(JSON.parse(result.output).marked_complete, ['1']);
    const after = fs.readFileSync(reqPath(), 'utf-8');
    assert.match(after, /\| 1 \| Which DB\? \| Pending \|/);
    assert.match(after, /\| 1 \| 1 \| Complete \|/);
  });

  // r12: a table whose only ID headers are a bare `Requirement` / `Req` and whose first column is
  // unnamed matches each row by EITHER cell, so a tie or one placeholder row never moves the ID.
  const eitherCellShapes = [
    ['N1 headed Milestone | Requirement, one TBD row', true, (s) => ['| Milestone | Requirement | Phase | Status |', '|---|---|---|---|', '| v1.0 | REQ-01 | 1 | Pending |', `| v1.0 | REQ-02 | 1 | ${s} |`, '| v1.1 | TBD | 2 | Pending |'], (s) => `| v1.0 | REQ-02 | 1 | ${s} |`],
    ['N1d unheaded Milestone | Requirement, one TBD row', false, (s) => ['| Milestone | Requirement | Phase | Status |', '|---|---|---|---|', '| v1.0 | REQ-01 | 1 | Pending |', `| v1.0 | REQ-02 | 1 | ${s} |`, '| v1.1 | TBD | 2 | Pending |'], (s) => `| v1.0 | REQ-02 | 1 | ${s} |`],
    ['N2 Phase | Requirement, a P2 / TBD row', true, (s) => ['| Phase | Requirement | Status |', '|---|---|---|', '| P1 | REQ-01 | Pending |', `| P1 | REQ-02 | ${s} |`, '| P2 | TBD | Pending |'], (s) => `| P1 | REQ-02 | ${s} |`],
    ['N4b Ref | Requirement, the ID in Ref and a one-token description', true, (s) => ['| Ref | Requirement | Phase | Status |', '|---|---|---|---|', '| REQ-01 | Login | 1 | Pending |', `| REQ-02 | OAuth2 | 1 | ${s} |`], (s) => `| REQ-02 | OAuth2 | 1 | ${s} |`],
    // r29: column 0 headed `Requirement` beside a later bare `Req` column that wins the score: column 0 still claims the ID.
    ['P headed Requirement | Req, the Req column wins the score, REQ-02 only in column 0', true, (s) => ['| Requirement | Req | Status |', '|---|---|---|', '| x | REQ-03 | Pending |', `| REQ-02 | REQ-01 | ${s} |`, '| y | REQ-04 | Pending |'], (s) => `| REQ-02 | REQ-01 | ${s} |`],
    ['P unheaded Requirement | Req, the Req column wins the score, REQ-02 only in column 0', false, (s) => ['| Requirement | Req | Status |', '|---|---|---|', '| x | REQ-03 | Pending |', `| REQ-02 | REQ-01 | ${s} |`, '| y | REQ-04 | Pending |'], (s) => `| REQ-02 | REQ-01 | ${s} |`],
    // r29: an integer-like header enumerates first in a row object, so the ID cell must not be read by key position.
    ['Q headed ID | 2024, REQ-02 in the ID column of row 2 and the 2024 column of row 3', true, (s) => ['| ID | 2024 | Status |', '|---|---|---|', '| REQ-01 | n | Pending |', `| REQ-02 | note | ${s} |`, '| REQ-03 | REQ-02 | Pending |'], (s) => `| REQ-02 | note | ${s} |`],
    ['Q unheaded ID | 2024, REQ-02 in the ID column of row 2 and the 2024 column of row 3', false, (s) => ['| ID | 2024 | Status |', '|---|---|---|', '| REQ-01 | n | Pending |', `| REQ-02 | note | ${s} |`, '| REQ-03 | REQ-02 | Pending |'], (s) => `| REQ-02 | note | ${s} |`],
    // r31: a repeated `Requirement` header: the Blocked status of the REQ-02 row (ID in column 0) must refuse the write.
    ['DUP_blocked headed Requirement | Requirement, REQ-02 in column 0', true, (s) => ['| Requirement | Requirement | Status |', '|---|---|---|', '| REQ-01 | Login | Pending |', `| REQ-02 | Logout | ${s} |`], (s) => `| REQ-02 | Logout | ${s} |`],
    ['DUP_blocked unheaded Requirement | Requirement, REQ-02 in column 0', false, (s) => ['| Requirement | Requirement | Status |', '|---|---|---|', '| REQ-01 | Login | Pending |', `| REQ-02 | Logout | ${s} |`], (s) => `| REQ-02 | Logout | ${s} |`],
  ];
  const eitherCellDoc = (isHeaded, lines) => ['# Requirements', '', '- [ ] **REQ-01**: first', '- [ ] **REQ-02**: second', '', ...(isHeaded ? ['## Traceability', ''] : []), ...lines, ''].join('\n');
  const phaseComplete = (text) => {
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap\n\n- [ ] Phase 1: The phase\n\n### Phase 1: The phase\n**Goal:** do it\n**Requirements:** REQ-02\n**Plans:** 1 plans\n');
    fs.writeFileSync(reqPath(), text);
    fs.writeFileSync(path.join(tmp, '.planning', 'STATE.md'), '# State\n\n**Current Phase:** 01\n**Current Phase Name:** The phase\n**Status:** In progress\n**Current Plan:** 01-01\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n');
    const p1 = path.join(tmp, '.planning', 'phases', '01-the-phase');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
    const result = runGsdTools(['phase', 'complete', '1'], tmp);
    assert.ok(result.success, `phase complete failed: ${result.error || result.output}`);
    return { after: fs.readFileSync(reqPath(), 'utf-8'), out: JSON.parse(result.output) };
  };
  for (const [label, isHeaded, table, row2] of eitherCellShapes) {
    const markReq02 = (text) => {
      fs.writeFileSync(reqPath(), text);
      const result = runGsdTools(['requirements', 'mark-complete', 'REQ-02'], tmp);
      assert.ok(result.success, `mark-complete failed: ${result.error}`);
      return JSON.parse(result.output);
    };

    test(`${label}: the table reads find the ID by either cell (#6651 r12)`, () => {
      const text = eitherCellDoc(isHeaded, table('Pending'));
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-02'), true);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-99'), false);
      assert.strictEqual(markdownTable.hasRequirementTable(text), true);
    });

    test(`${label}: mark-complete on a Blocked row is status_refused and the file is byte-unchanged (#6651 r12)`, () => {
      const text = eitherCellDoc(isHeaded, table('Blocked'));
      const out = markReq02(text);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.strictEqual(fs.readFileSync(reqPath(), 'utf-8'), text);
    });

    test(`${label}: mark-complete on a Pending row writes Complete to that row (#6651 r12)`, () => {
      const text = eitherCellDoc(isHeaded, table('Pending'));
      const out = markReq02(text);
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      assert.deepStrictEqual(out.status_refused, []);
      const after = fs.readFileSync(reqPath(), 'utf-8');
      assert.match(after, /- \[x\] \*\*REQ-02\*\*/);
      assert.match(after, /- \[ \] \*\*REQ-01\*\*/);
      assert.ok(after.includes(row2('Complete')), `row not completed:\n${after}`);
      assert.ok(after.includes(table('Pending')[2]), 'the REQ-01 row is untouched');
    });

    test(`${label}: phase complete on a Blocked row keeps the checkbox and the row (#6651 r12)`, () => {
      const { after } = phaseComplete(eitherCellDoc(isHeaded, table('Blocked')));
      assert.match(after, /- \[ \] \*\*REQ-02\*\*/);
      assert.ok(after.includes(row2('Blocked')), `row changed:\n${after}`);
    });

    test(`${label}: phase complete on a Pending row writes Complete to that row (#6651 r12)`, () => {
      const { after } = phaseComplete(eitherCellDoc(isHeaded, table('Pending')));
      assert.match(after, /- \[x\] \*\*REQ-02\*\*/);
      assert.ok(after.includes(row2('Complete')), `row not completed:\n${after}`);
    });
  }

  // r13: in a table whose first column competes with the requirement-ID column, an ID that more than one row could
  // hold (by either cell) is ambiguous: nothing is written, the checkbox stays, the report names it.
  const ambiguousShapes = [
    ['D headed Ref | Requirement, REQ-02 in row 1 Requirement and row 2 Ref', true, ['| Ref | Requirement | Phase | Status |', '|---|---|---|---|', '| REQ-01 | REQ-02 | 1 | Pending |', '| REQ-02 | OAuth2 | 2 | Pending |']],
    ['E headed Ref | Requirement, REQ-02 in row 1 Ref and row 2 Requirement (Blocked)', true, ['| Ref | Requirement | Phase | Status |', '|---|---|---|---|', '| REQ-02 | REQ-01 | 1 | Pending |', '| REQ-03 | REQ-02 | 2 | Blocked |']],
    ['F unheaded Depends | Requirement, REQ-02 in row 1 Depends and row 2 Requirement (Blocked)', false, ['| Depends | Requirement | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| — | REQ-02 | Blocked |']],
    ['G headed Key | Req, REQ-02 in row 1 Key and row 2 Req', true, ['| Key | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-03 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    ['G unheaded Key | Req, REQ-02 in row 1 Key and row 2 Req', false, ['| Key | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-03 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    ['H headed # | Req, REQ-02 in row 1 # and row 2 Req', true, ['| # | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-03 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    ['H unheaded # | Req, REQ-02 in row 1 # and row 2 Req', false, ['| # | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-03 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    // r25: column 0 holds more requirement IDs than the Req column and so wins the score; the either-cell rule still applies.
    ['I headed Key | Req, column 0 wins the score, REQ-02 in row 1 Key and row 3 Req', true, ['| Key | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['I unheaded Key | Req, column 0 wins the score, REQ-02 in row 1 Key and row 3 Req', false, ['| Key | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['J headed # | Req, column 0 wins the score, REQ-02 in row 1 # and row 3 Req', true, ['| # | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['J unheaded # | Req, column 0 wins the score, REQ-02 in row 1 # and row 3 Req', false, ['| # | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['K headed Ref | Requirement, column 0 wins the score, REQ-02 in row 1 Ref and row 3 Requirement', true, ['| Ref | Requirement | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['K unheaded Ref | Requirement, column 0 wins the score, REQ-02 in row 1 Ref and row 3 Requirement', false, ['| Ref | Requirement | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | x | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    // r27: a `#` column between column 0 and the Requirement column wins the score; column 0 and Requirement are both alternates.
    ['W_mid headed Ref | # | Requirement, the middle # wins the score, REQ-02 in row 1 Ref and row 3 Requirement', true, ['| Ref | # | Requirement | Status |', '|---|---|---|---|', '| REQ-02 | REQ-06 | REQ-01 | Pending |', '| x | REQ-04 | y | Pending |', '| z | REQ-05 | REQ-02 | Pending |']],
    ['W_mid unheaded Ref | # | Requirement, the middle # wins the score, REQ-02 in row 1 Ref and row 3 Requirement', false, ['| Ref | # | Requirement | Status |', '|---|---|---|---|', '| REQ-02 | REQ-06 | REQ-01 | Pending |', '| x | REQ-04 | y | Pending |', '| z | REQ-05 | REQ-02 | Pending |']],
    // r29: column 0 headed `Requirement` beside a later bare `Req` column: both claim the ID, so two rows are ambiguous.
    ['R headed Requirement | Req, REQ-02 in row 1 column 0 and row 2 Req', true, ['| Requirement | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    ['R unheaded Requirement | Req, REQ-02 in row 1 column 0 and row 2 Req', false, ['| Requirement | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-04 | REQ-02 | Pending |']],
    ['R_blocked headed Requirement | Req, REQ-02 in row 1 column 0 and row 2 Req (Blocked)', true, ['| Requirement | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-03 | REQ-02 | Blocked |']],
    ['R_blocked unheaded Requirement | Req, REQ-02 in row 1 column 0 and row 2 Req (Blocked)', false, ['| Requirement | Req | Status |', '|---|---|---|', '| REQ-02 | REQ-01 | Pending |', '| REQ-03 | REQ-02 | Blocked |']],
    // r31: a repeated header keeps one value per name in a row record; the write must read the cells by position as the reads do.
    ['DUP_amb headed Requirement | Requirement, REQ-02 in row 1 column 0 and row 2 column 1', true, ['| Requirement | Requirement | Status |', '|---|---|---|', '| REQ-02 | Login | Pending |', '| REQ-05 | REQ-02 | Pending |']],
    ['DUP_amb unheaded Requirement | Requirement, REQ-02 in row 1 column 0 and row 2 column 1', false, ['| Requirement | Requirement | Status |', '|---|---|---|', '| REQ-02 | Login | Pending |', '| REQ-05 | REQ-02 | Pending |']],
  ];

  // r27: REQ-01 sits only in the Requirement column of the W_mid table (the middle # column wins the score): the reads still find it.
  for (const [label, isHeaded] of [['W_mid headed', true], ['W_mid unheaded', false]]) {
    test(`${label}: a row held only by the Requirement cell is found by traceabilityRowIds and traceabilityRowExists (#6651 r27)`, () => {
      const lines = ['| Ref | # | Requirement | Status |', '|---|---|---|---|', '| REQ-02 | REQ-06 | REQ-01 | Pending |', '| x | REQ-04 | y | Pending |', '| z | REQ-05 | REQ-02 | Pending |'];
      const text = eitherCellDoc(isHeaded, lines);
      assert.ok(markdownTable.traceabilityRowIds(text).has('REQ-01'), `REQ-01 missing: ${[...markdownTable.traceabilityRowIds(text)]}`);
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-01'), true);
    });
  }
  for (const [label, isHeaded, lines] of ambiguousShapes) {
    const text = eitherCellDoc(isHeaded, lines);

    test(`${label}: the write refuses, and the reads still see rows (#6651 r13)`, () => {
      const write = markdownTable.updateTraceabilityCell(
        text, (_row, _index, idCell) => markdownTable.requirementIdMatches(idCell, 'REQ-02'), 'Status', ' Complete ',
      );
      assert.deepStrictEqual(write, { ok: false, reason: markdownTable.AMBIGUOUS_REQUIREMENT_ROW });
      assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-02'), true);
      assert.strictEqual(markdownTable.hasRequirementTable(text), true);
    });

    test(`${label}: mark-complete writes nothing and reports the requirement refused as ambiguous (#6651 r13)`, () => {
      fs.writeFileSync(reqPath(), text);
      const result = runGsdTools(['requirements', 'mark-complete', 'REQ-02'], tmp);
      assert.ok(result.success, `mark-complete failed: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.strictEqual(out.updated, false);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.already_complete, []);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: '', reason: 'ambiguous requirement row' }]);
      assert.strictEqual(out.write_set_complete, false);
      assert.strictEqual(fs.readFileSync(reqPath(), 'utf-8'), text);
    });

    test(`${label}: phase complete writes nothing to REQUIREMENTS.md and warns (#6651 r13)`, () => {
      const { after, out } = phaseComplete(text);
      assert.strictEqual(after, text);
      assert.match(after, /- \[ \] \*\*REQ-02\*\*/);
      assert.ok(
        out.warnings.some((w) => /Traceability row write refused for REQ-ID\(s\) cited by ROADMAP \(more than one row could be the requirement's, ambiguous requirement row\): REQ-02$/.test(w)),
        `no ambiguous-row warning for REQ-02: ${JSON.stringify(out.warnings)}`,
      );
    });

    // The completed twin of each shape, its checkbox ticked: `revert-phase` must refuse the ambiguous ID the same way.
    const completed = eitherCellDoc(isHeaded, lines.map((l) => l.replace(/\| (Pending|Blocked) \|$/, '| Complete |'))).replace('- [ ] **REQ-02**', '- [x] **REQ-02**');

    test(`${label}: revert-phase writes nothing and reports the requirement refused as ambiguous (#6651 r14)`, () => {
      fs.writeFileSync(reqPath(), completed);
      const result = runGsdTools(['requirements', 'revert-phase', 'REQ-02'], tmp);
      assert.ok(result.success, `revert-phase failed: ${result.error}`);
      const out = JSON.parse(result.output);
      assert.deepStrictEqual(out.reverted, []);
      assert.deepStrictEqual(out.refused, [{ requirement: 'REQ-02', reason: 'ambiguous requirement row' }]);
      assert.deepStrictEqual(out.unchanged, []);
      assert.strictEqual(fs.readFileSync(reqPath(), 'utf-8'), completed);
    });
  }

  test('phase complete reads the Traceability IDs through the ranked table read: an ID in a competing first column is not "missing" (#6651 r14 probe E)', () => {
    const { out } = phaseComplete(eitherCellDoc(true, ambiguousShapes[1][2]));
    assert.deepStrictEqual(out.warnings.filter((w) => /missing from Traceability table/.test(w)), []);
  });

  // r16: one ID column per table and one table list for every read and write.
  test('a headed table with no named ID header and a leading checkbox column binds the Item column: no missing warning, rows written (#2203, #6651 r16 T2)', () => {
    const text = eitherCellDoc(true, ['| Done | Item | Phase | Status |', '|---|---|---|---|', '| ☐ | REQ-01 | 1 | Pending |', '| ☐ | REQ-02 | 1 | Pending |']);
    assert.deepStrictEqual([...markdownTable.traceabilityRowIds(text)].sort(), ['REQ-01', 'REQ-02']);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-02'), true);
    const { after, out } = phaseComplete(text);
    assert.deepStrictEqual(out.warnings.filter((w) => /missing from Traceability table/.test(w)), []);
    assert.match(after, /- \[x\] \*\*REQ-02\*\*/);
    assert.ok(after.includes('| ☐ | REQ-02 | 1 | Complete |'), `row not completed:\n${after}`);
    assert.ok(after.includes('| ☐ | REQ-01 | 1 | Pending |'), 'the REQ-01 row is untouched');
  });

  test('two ranked Status tables under one Traceability heading: the reads see the rows the write binds (#6651 r16 T3)', () => {
    const text = eitherCellDoc(true, ['| Requirement | Phase | Status |', '|---|---|---|', '| REQ-01 | 1 | Pending |', '', '| ID | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Pending |']);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'REQ-02'), true);
    assert.deepStrictEqual([...markdownTable.traceabilityRowIds(text)].sort(), ['REQ-01', 'REQ-02']);
    const { after, out } = phaseComplete(text);
    assert.deepStrictEqual(out.warnings.filter((w) => /missing from Traceability table/.test(w)), []);
    assert.ok(after.includes('| REQ-02 | 1 | Complete |'), `row not completed:\n${after}`);
  });

  test('a `Phase | Requirement` table keeps the ID under Requirement, and a Phase cell never takes the write (#6651 r12)', () => {
    const text = body(['| Phase | Requirement | Status |', '|---|---|---|', '| 01 | KNOWN-01 | Pending |', '| 02 | OTHER-01 | Pending |']);
    assert.match(writeStatus(text).value, /\| 01 \| KNOWN-01 \| Complete \|/);
    assert.strictEqual(markdownTable.traceabilityRowExists(text, 'KNOWN-01'), true);
  });

  // r10 finding 3: the table reads do linear work in the number of tables. The probe counts every
  // callback an Array method runs during the call (a quadratic `.some` / `.find` inside a table
  // loop shows up as growth by 4x when the table count doubles); no timing is asserted. The
  // counting runs in a child process, so no Array prototype of this test process is patched.
  const COUNTER_SCRIPT = `
    const names = ['some', 'find', 'findIndex', 'filter', 'map', 'reduce', 'every', 'forEach'];
    const originals = names.map((n) => Array.prototype[n]);
    const mt = require(process.argv[1]);
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {
      const { call, texts } = JSON.parse(input);
      const counts = texts.map((text) => {
        let calls = 0;
        names.forEach((n, i) => {
          Array.prototype[n] = function counted(cb, ...rest) {
            return originals[i].call(this, typeof cb === 'function' ? function wrapped(...a) { calls++; return cb.apply(this, a); } : cb, ...rest);
          };
        });
        try { if (call === 'hasRequirementTable') mt.hasRequirementTable(text); else mt.traceabilityRowExists(text, 'MISSING-1'); } finally { names.forEach((n, i) => { Array.prototype[n] = originals[i]; }); }
        return calls;
      });
      process.stdout.write(JSON.stringify(counts));
    });
  `;
  const countedCallbacks = (call, texts) => {
    const result = runNode(['-e', COUNTER_SCRIPT, path.resolve(__dirname, '../gsd-core/bin/lib/markdown-table.cjs')], {
      input: JSON.stringify({ call, texts }),
    });
    assert.strictEqual(result.exitCode, 0, `counter child failed: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const manyTables = {
    'headed Item/Status tables (tier 3)': (n) => '# R\n\n## Traceability\n\n' + Array.from({ length: n }, (_, i) => `| Item | Status |\n|---|---|\n| X${i} | Pending |\n`).join('\n'),
    'unheaded ID/Status tables (tier 2)': (n) => '# R\n\n- [ ] **X-0**: x\n\n' + Array.from({ length: n }, (_, i) => `| ID | Status |\n|---|---|\n| X-${i} | Pending |\n`).join('\n'),
    'Status-less Requirement tables': (n) => '# R\n\n' + Array.from({ length: n }, (_, i) => `| Requirement | Phase |\n|---|---|\n| X-${i} | 1 |\n`).join('\n'),
  };
  for (const [label, make] of Object.entries(manyTables)) {
    for (const name of ['traceabilityRowExists', 'hasRequirementTable']) {
      test(`${name} over ${label}: callback count grows linearly in the table count (#6651 r10)`, () => {
        const counts = countedCallbacks(name, [200, 400, 800].map((n) => make(n)));
        assert.ok(counts[0] > 0);
        // Linear work doubles (ratio ~2); quadratic work quadruples (ratio ~4).
        assert.ok(counts[1] / counts[0] < 2.6, `200 -> 400 tables: ${counts[0]} -> ${counts[1]} callbacks`);
        assert.ok(counts[2] / counts[1] < 2.6, `400 -> 800 tables: ${counts[1]} -> ${counts[2]} callbacks`);
      });
    }
  }
});
