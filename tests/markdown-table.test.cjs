'use strict';

/**
 * Behavioral tests for markdown-table.cjs
 *
 * Module: gsd-core/bin/lib/markdown-table.cjs
 * Exports: parseMarkdownTable, matchTableSchema, TABLE_SCHEMAS
 *
 * Covers:
 *   - parseMarkdownTable happy path (4-col + 5-col headers, cells addressed by name)
 *   - BOUNDARY coverage: ragged data rows at limit-1 / limit / limit+1 cell counts
 *   - malformed-input error paths (empty, non-string, no table, missing delimiter row)
 *   - matchTableSchema resolving every canonical variant + null for unknown headers
 *   - fast-check round-trip property test
 *   - registry <-> template/workflow parity guard (ADR-2143 §3 Generative-Fix-
 *     Divergence guard) — every TABLE_SCHEMAS header must appear verbatim in the
 *     source file that generates it
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const {
  migrateQuickTasksTable, parseMarkdownTable, matchTableSchema, TABLE_SCHEMAS, appendQuickTaskRow, findTableBySchema, findTableWithColumns, updateTableCell, deleteTableRow, resetQuickTaskRows, pruneQuickTaskRows, QUICK_TASKS_SECTION_ABSENT, fencedLineFlags, hiddenLineStarts } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { buildHeader, normalize } = require('../scripts/lint-table-schema-drift.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const ROOT = path.join(__dirname, '..');

// ─── parseMarkdownTable: happy path ───────────────────────────────────────────

describe('parseMarkdownTable: happy path', () => {
  test('parses a 4-column flat RoadmapProgress table, cells addressed by name', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- | --- |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
      '| 2. Beta | 1/2 | In Progress | |',
    ].join('\n');

    const result = parseMarkdownTable(src);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.columns, ['Phase', 'Plans Complete', 'Status', 'Completed']);
    assert.equal(result.value.rows.length, 2);
    assert.equal(result.value.rows[0]['Phase'], '1. Alpha');
    assert.equal(result.value.rows[0]['Plans Complete'], '2/2');
    assert.equal(result.value.rows[0]['Status'], 'Complete');
    assert.equal(result.value.rows[1]['Status'], 'In Progress');
  });

  test('parses a 5-column milestone-grouped RoadmapProgress table, cells addressed by name', () => {
    const src = [
      '| Phase | Milestone | Plans Complete | Status | Completed |',
      '|---|---|---|---|---|',
      '| 1. Alpha | v1.0 | 2/2 | Complete | ✅ |',
      '| 2. Beta | v1.1 | 0/3 | Planned | |',
    ].join('\n');

    const result = parseMarkdownTable(src);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.columns, ['Phase', 'Milestone', 'Plans Complete', 'Status', 'Completed']);
    assert.equal(result.value.rows[0]['Milestone'], 'v1.0');
    assert.equal(result.value.rows[1]['Milestone'], 'v1.1');
    assert.equal(result.value.rows[1]['Status'], 'Planned');
  });

  test('finds the FIRST table when the section has leading prose', () => {
    const src = [
      'Some intro prose before the table.',
      '',
      '| Requirement | Phase | Status |',
      '| --- | --- | --- |',
      '| R1 | 1 | Done |',
    ].join('\n');

    const result = parseMarkdownTable(src);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.columns, ['Requirement', 'Phase', 'Status']);
    assert.equal(result.value.rows[0]['Requirement'], 'R1');
  });
});

// ─── BOUNDARY coverage: ragged data rows ──────────────────────────────────────

describe('parseMarkdownTable: boundary coverage (ragged rows)', () => {
  const header = '| Phase | Plans Complete | Status | Completed |';
  const delimiter = '| --- | --- | --- | --- |';

  test('limit-1: a 3-cell data row (one short of the 4-column header) is a typed error', () => {
    const src = [header, delimiter, '| 1. Alpha | 2/2 | Complete |'].join('\n');
    const result = parseMarkdownTable(src);
    assert.equal(result.ok, false);
    assert.match(result.reason, /row 1 has 3 cells, expected 4/);
  });

  test('limit: a 4-cell data row (exactly matching the 4-column header) parses ok', () => {
    const src = [header, delimiter, '| 1. Alpha | 2/2 | Complete | ✅ |'].join('\n');
    const result = parseMarkdownTable(src);
    assert.equal(result.ok, true);
    assert.equal(result.value.rows.length, 1);
  });

  test('limit+1: a 5-cell data row (one over the 4-column header) is a typed error', () => {
    const src = [header, delimiter, '| 1. Alpha | 2/2 | Complete | ✅ | extra |'].join('\n');
    const result = parseMarkdownTable(src);
    assert.equal(result.ok, false);
    assert.match(result.reason, /row 1 has 5 cells, expected 4/);
  });
});

// ─── Malformed input ──────────────────────────────────────────────────────────

describe('parseMarkdownTable: malformed input', () => {
  test('empty string returns a typed error', () => {
    const result = parseMarkdownTable('');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'empty or non-string input');
  });

  test('whitespace-only string returns a typed error', () => {
    const result = parseMarkdownTable('   \n  \n  ');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'empty or non-string input');
  });

  test('non-string input returns a typed error, does not throw', () => {
    let result;
    assert.doesNotThrow(() => {
      result = parseMarkdownTable(42);
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'empty or non-string input');
  });

  test('content with no pipe table returns a typed error', () => {
    const result = parseMarkdownTable('# Heading\n\nJust some prose, no table here.\n');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no table found');
  });

  test('missing delimiter row returns a typed error', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
    ].join('\n');
    const result = parseMarkdownTable(src);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'missing delimiter row');
  });

  test('delimiter row present but column count mismatch returns a typed error', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
    ].join('\n');
    const result = parseMarkdownTable(src);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'delimiter/header column count mismatch');
  });
});

// ─── matchTableSchema ──────────────────────────────────────────────────────────

describe('matchTableSchema', () => {
  test('resolves every canonical variant header to its {id,label}', () => {
    for (const [id, variants] of Object.entries(TABLE_SCHEMAS)) {
      for (const variant of variants) {
        const match = matchTableSchema(variant.columns);
        assert.deepEqual(
          match,
          { id, label: variant.label },
          `expected ${id}/${variant.label} to resolve for columns ${JSON.stringify(variant.columns)}`,
        );
      }
    }
  });

  test('returns null for an unknown header', () => {
    const match = matchTableSchema(['Foo', 'Bar', 'Baz']);
    assert.equal(match, null);
  });

  test('returns null when column order differs from every variant', () => {
    const match = matchTableSchema(['Status', 'Phase', 'Plans Complete', 'Completed']);
    assert.equal(match, null);
  });

  test('returns null when column count differs from every variant', () => {
    const match = matchTableSchema(['Phase', 'Plans Complete', 'Status']);
    assert.equal(match, null);
  });
});

// ─── Property test: round-trip render -> parse ────────────────────────────────

describe('parseMarkdownTable: property-based round-trip', () => {
  // Safe cell text: no '|' or newline, non-empty, bounded length.
  const safeCell = fc
    .string({ minLength: 1, maxLength: 8 })
    .filter((s) => !s.includes('|') && !s.includes('\n') && !s.includes('\r') && s.trim().length > 0)
    .map((s) => s.trim());

  const safeColumnName = fc
    .string({ minLength: 1, maxLength: 6 })
    .filter((s) => !s.includes('|') && !s.includes('\n') && !s.includes('\r') && s.trim().length > 0)
    .map((s) => s.trim());

  function renderTable(columns, rows) {
    const lines = [];
    lines.push(`| ${columns.join(' | ')} |`);
    lines.push(`| ${columns.map(() => '---').join(' | ')} |`);
    for (const row of rows) {
      lines.push(`| ${row.join(' | ')} |`);
    }
    return lines.join('\n');
  }

  // A table's rows depend on its column count, so derive the rows arbitrary
  // from the generated columns via .chain() (dependent arbitrary generation) —
  // never fc.sample() inside a property, which breaks shrinking/reproducibility.
  const tableArb = fc.uniqueArray(safeColumnName, { minLength: 1, maxLength: 4 }).chain((columns) =>
    fc.tuple(
      fc.constant(columns),
      fc.array(fc.array(safeCell, { minLength: columns.length, maxLength: columns.length }), { maxLength: 4 }),
    ),
  );

  test('property: rendering a table then parsing it round-trips columns and row values', () => {
    fc.assert(
      fc.property(tableArb, ([columns, rows]) => {
        const src = renderTable(columns, rows);

        const result = parseMarkdownTable(src);
        assert.equal(result.ok, true, `expected ok:true, got ${JSON.stringify(result)}`);
        assert.deepEqual(result.value.columns, columns);
        assert.equal(result.value.rows.length, rows.length);
        rows.forEach((cells, i) => {
          columns.forEach((col, j) => {
            assert.equal(result.value.rows[i][col], cells[j]);
          });
        });
      }),
    );
  });
});

// ─── appendQuickTaskRow (#2133) ────────────────────────────────────────────────

describe('appendQuickTaskRow (#2133)', () => {
  const noStatusState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  const withStatusState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Status | Directory |',
    '|---|-------------|------|--------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | Pass | — |',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  // Review of #6561 (Major 1, the same class): the row goes right after the table parseMarkdownTable read, never
  // after a later pipe line in the section (a second table, a one-pipe note), where it would leave the table.
  for (const [label, before, after] of [
    ['a second table later in the section', [], ['', '| Note | Value |', '|---|---|', '| keep | me |']],
    ['a one-pipe note after a blank line', [], ['', '| see the archive']],
    ['a one-pipe line before the table and a note after it', ['| note', ''], ['', '| see the archive']],
  ]) {
    test(`${label}: the row is appended to the Quick Tasks table`, () => {
      const head = ['# STATE', '', '### Quick Tasks Completed', '', ...before,
        '| # | Description | Date | Commit | Directory |', '|---|-------------|------|--------|-----------|',
        '| 1 | fix typo | 2026-01-01 | abc1234 | — |'];
      const tail = [...after, '', '### Blockers/Concerns', 'None'];
      const row = '| 2 | add import | 2026-07-13 | a574966 | — |';
      assert.deepEqual(appendQuickTaskRow([...head, ...tail].join('\n'), { description: 'add import', date: '2026-07-13', commit: 'a574966' }), {
        ok: true, value: { content: [...head, row, ...tail].join('\n'), row, variant: 'no-status', warnings: [] },
      });
    });
  }

  // #6389: rows below a gap are rows of the same table. The new row goes below the last of them, so table order stays
  // append order, and its number is one more than any of theirs.
  describe('a table whose rows are split by a gap', () => {
    const HEAD = ['# STATE', '', '### Quick Tasks Completed', '',
      '| # | Description | Date | Commit | Directory |', '|---|-------------|------|--------|-----------|'];
    const END = ['', '### Blockers/Concerns', 'None'];
    const old = (n) => `| ${n} | task ${n} | 2026-01-01 | c${n} | — |`;
    const commented = ['', '<!--', old(90), '-->'];
    const otherTable = ['', HEAD[4], HEAD[5], old(80)];
    for (const [label, before, after, number] of [
      ['a blank line', [old(1), '', old(2)], [], 3],
      ['several blank lines', [old(1), '', '', '', old(2)], [], 3],
      ['prose', [old(1), 'prose', old(2)], [], 3],
      ['a one-line comment', [old(1), '<!-- older ones above -->', old(2)], [], 3],
      ['a fenced example', [old(1), '', '```', old(90), '```', '', old(2)], [], 3],
      ['a commented-out row', [old(1), ...commented, old(2)], [], 3],
      ['a table of another width', [old(1), '', '| Note | Value |', '|---|---|', '| keep | me |', '', old(2)], [], 3],
      ['a one-pipe note above the later rows', [old(1), '', '| see the archive', old(2)], [], 3],
      ['a gap right below the header', ['', old(1), old(2)], [], 3],
      ['two gaps, with the highest number in the middle', [old(1), '', old(12), '', old(3)], [], 13],
      ['a gap, with more rows than the highest number', [old(1), '', '| 260101-abc | q | d | c | x |', old(1)], [], 4],
      ['a gap, with a one-pipe note further down', [old(1), '', old(2)], ['', '| see the archive'], 3],
      ['a gap, with a fenced example further down', [old(1), '', old(2)], ['', '~~~', old(90), '~~~'], 3],
      ['a gap, with commented-out rows further down', [old(1), '', old(2)], commented, 3],
      ['a gap, with a comment that never closes, which hides its own line only', [old(1), '', old(2), '', '<!--', old(3)], [], 4],
      ['a gap, with a second table further down', [old(1), '', old(2)], otherTable, 3],
      // (controls) none of these is a row of the table
      ['no gap, with commented-out rows below (control)', [old(1)], commented, 2],
      ['no gap, with a second table split by a blank line below (control)', [old(1)], [...otherTable, '', old(81)], 2],
      ['no gap, with a stray delimiter line below (control)', [old(1)], ['', HEAD[5]], 2],
    ]) {
      for (const eol of ['\n', '\r\n']) {
        test(`${label} (${eol === '\n' ? 'LF' : 'CRLF'}): the row goes below the last row, numbered past every row`, () => {
          const row = `| ${number} | add import | 2026-07-13 | a574966 | — |`;
          assert.deepEqual(
            appendQuickTaskRow([...HEAD, ...before, ...after, ...END].join(eol), { description: 'add import', date: '2026-07-13', commit: 'a574966' }),
            { ok: true, value: { content: [...HEAD, ...before, row, ...after, ...END].join(eol), row, variant: 'no-status', warnings: [] } },
          );
        });
      }
    }

    // Whatever gaps a table has, once they are removed the rows stand in append order, so the prune keeps the newest N.
    test('property: rows appended to a split table are the ones a prune keeps after the gaps are removed', () => {
      const { pruneQuickTaskRows } = require('../gsd-core/bin/lib/markdown-table.cjs');
      const gapArb = fc.constantFrom([''], ['', ''], ['prose'], ['', '```', old(90), '```'], ['', '<!--', old(91), '-->'],
        ['', '| Note | Value |', '|---|---|', '| keep | me |', '']);
      fc.assert(fc.property(
        fc.array(fc.tuple(fc.nat(4), gapArb), { minLength: 1, maxLength: 4 }), fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }),
        (runs, appends, keep) => {
          let next = 1;
          const body = [];
          for (const [size, gap] of runs) body.push(...Array.from({ length: size }, () => old(next++)), ...gap);
          body.push(old(next++));
          let state = [...HEAD, ...body, ...END].join('\n');
          for (let k = 0; k < appends; k++) {
            const appended = appendQuickTaskRow(state, { description: `new ${k}`, date: 'd', commit: 'c' });
            assert.equal(appended.ok, true, appended.reason);
            state = appended.value.content;
          }
          const numbered = findNumbers(state);
          const repaired = [...HEAD, ...numbered.map(([, line]) => line), ...END].join('\n');
          const pruned = pruneQuickTaskRows(repaired, keep);
          assert.equal(pruned.ok, true, pruned.reason);
          const all = Array.from({ length: next - 1 + appends }, (_, i) => i + 1);
          assert.deepEqual(numbered.map(([n]) => n), all, 'every row once, in append order');
          assert.deepEqual(findNumbers(pruned.value.content).map(([n]) => n), all.slice(-keep));
        },
      ), { seed: 6389 });
      /** The `#` and text of each five-cell row in document order, the examples (90 and up) left out. */
      function findNumbers(state) {
        return splitLines(state).map((line) => [line.split('|'), line])
          .filter(([cells]) => cells.length === 7).map(([cells, line]) => [Number(cells[1]), line]).filter(([n]) => n < 90);
      }
    });
  });

  test('5-col no-status table: appends a 5-cell row, content contains it, variant is no-status', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'add missing import',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.variant, 'no-status');
    assert.equal(result.value.row, '| 2 | add missing import | 2026-07-13 | a574966 | — |');
    assert.ok(result.value.content.includes(result.value.row));
  });

  test('6-col with-status table: appends a 6-cell row, variant is with-status', () => {
    const result = appendQuickTaskRow(withStatusState, {
      description: 'bump version',
      date: '2026-07-13',
      commit: 'b6fc5f6',
      status: 'Needs Review',
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.variant, 'with-status');
    assert.equal(result.value.row, '| 2 | bump version | 2026-07-13 | b6fc5f6 | Needs Review | — |');
    assert.ok(result.value.content.includes(result.value.row));
  });

  test('unknown/garbled header (4-col table): fails loud with a reason instead of silently skipping', () => {
    const garbled = [
      '# STATE',
      '',
      '### Quick Tasks Completed',
      '',
      '| Foo | Bar | Baz | Qux |',
      '|---|---|---|---|',
      '| 1 | 2 | 3 | 4 |',
    ].join('\n');
    const result = appendQuickTaskRow(garbled, { description: 'x', date: '2026-07-13', commit: 'abc' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /unrecognized Quick Tasks schema/);
  });

  test('no "Quick Tasks Completed" section: fails loud with a reason', () => {
    const noSection = '# STATE\n\n### Blockers/Concerns\nNone\n';
    const result = appendQuickTaskRow(noSection, { description: 'x', date: '2026-07-13', commit: 'abc' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, QUICK_TASKS_SECTION_ABSENT);
  });

  test('boundary: next row number is 1 with zero data rows, 3 with two data rows', () => {
    const zeroRows = [
      '# STATE',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
    ].join('\n');
    const zeroResult = appendQuickTaskRow(zeroRows, { description: 'x', date: '2026-07-13', commit: 'abc' });
    assert.equal(zeroResult.ok, true);
    assert.match(zeroResult.value.row, /^\| 1 \|/);

    const twoRows = [
      '# STATE',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 1 | first | 2026-01-01 | aaa1111 | — |',
      '| 2 | second | 2026-01-02 | bbb2222 | — |',
    ].join('\n');
    const twoResult = appendQuickTaskRow(twoRows, { description: 'x', date: '2026-07-13', commit: 'abc' });
    assert.equal(twoResult.ok, true);
    assert.match(twoResult.value.row, /^\| 3 \|/);
  });

  test('appended row cell count equals the header column count (round-trips via parseMarkdownTable)', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'round trip check',
      date: '2026-07-13',
      commit: 'ccc3333',
    });
    assert.equal(result.ok, true);
    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows.length, 2);
    for (const row of reparsed.value.rows) {
      assert.equal(Object.keys(row).length, reparsed.value.columns.length);
    }
  });

  // ─── Regression: cell-value escaping (#2242 review Fix 1) ──────────────────
  // A raw `|` or newline in `description` used to be inserted verbatim,
  // corrupting the table (extra column / a fake extra row) — the now-fail-loud
  // parseMarkdownTable rejects the resulting ragged row.

  test('description containing "|" round-trips: ok:true, no ragged row, cell value preserved', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'fix a | b bug',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);

    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true, `expected ok:true (not a ragged-row error), got ${JSON.stringify(reparsed)}`);
    assert.equal(reparsed.value.rows.length, 2);
    assert.equal(reparsed.value.rows[1]['Description'], 'fix a | b bug');
  });

  // ─── Regression: backslash escaping (CodeQL js/incomplete-sanitization) ────
  // escapeCell used to escape `|` -> `\|` without first escaping a literal `\`,
  // so a description with a raw backslash (e.g. a Windows path) could produce
  // an escape sequence that splitTableRow misreads on unescape. escapeCell now
  // escapes `\` -> `\\` before `|` -> `\|`, and splitTableRow reverses both.

  test('description containing a literal backslash round-trips byte-for-byte', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'fix C:\\path bug',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);

    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true, `expected ok:true (not a ragged-row error), got ${JSON.stringify(reparsed)}`);
    assert.equal(reparsed.value.rows.length, 2);
    assert.equal(reparsed.value.rows[1]['Description'], 'fix C:\\path bug');
  });

  test('description containing backslash-pipe ("a\\|b") round-trips to exactly "a\\|b"', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'a\\|b',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);

    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true, `expected ok:true (not a ragged-row error), got ${JSON.stringify(reparsed)}`);
    assert.equal(reparsed.value.rows.length, 2);
    assert.equal(reparsed.value.rows[1]['Description'], 'a\\|b');
  });

  test('description containing a newline collapses to a single-line cell and round-trips', () => {
    const result = appendQuickTaskRow(noStatusState, {
      description: 'line one\nline two',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);
    // Collapsed to a single line: the row itself must not contain a newline.
    assert.ok(!result.value.row.includes('\n'));

    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true, `expected ok:true (not a ragged-row error), got ${JSON.stringify(reparsed)}`);
    assert.equal(reparsed.value.rows.length, 2);
    assert.equal(reparsed.value.rows[1]['Description'], 'line one line two');
  });

  // ─── Regression: CRLF preservation (#2242 review Fix 3) ─────────────────────
  // section.body used to be split on /\r?\n/ and rejoined with '\n', downgrading
  // a CRLF section to mixed EOL.

  test('CRLF-input STATE.md keeps \\r\\n in the touched section (no mixed EOL)', () => {
    const crlfState = noStatusState.replace(/\n/g, '\r\n');
    const result = appendQuickTaskRow(crlfState, {
      description: 'crlf check',
      date: '2026-07-13',
      commit: 'a574966',
    });
    assert.equal(result.ok, true);

    const section = result.value.content.split('### Blockers/Concerns')[0];
    // No mixed EOL: every line break in the touched section is \r\n, and there
    // must be no bare \n (i.e. no \n NOT preceded by \r).
    assert.ok(!/(?<!\r)\n/.test(section), 'expected no bare \\n (mixed EOL) in the touched section');
    assert.ok(section.includes('\r\n'), 'expected \\r\\n to be preserved in the touched section');
  });
});

// ─── quick-tasks-append: canonical row + no forced progress re-derive (#3356) ──
//
// #3356 named two independent, silent (exit 0, ok:true) defects in
// `routeQuickTasksAppend` (gsd-core/bin/gsd-tools.cjs): (1) the emitted `#`
// cell was hardcoded to a positional ordinal and `Directory` hardcoded to
// `'—'`, so the row could never match the canonical row `workflows/
// quick.md`'s Step 7c documents even though quick.md:635 (pre-fix :617)
// claimed the CLI performs "the equivalent write"; (2) the route called
// `readModifyWriteStateMd` with no `options`, so `resync` defaulted `true`
// and a single Quick Tasks body-table row append forced a full disk
// re-derive of the `progress.*` frontmatter block, silently overwriting any
// curated counters that diverge from what's on disk.
//
// Both are fixed here: `appendQuickTaskRow`'s `QuickTaskFields.quickId`
// widens the pure row constructor (unit-level, this describe block), and
// `routeQuickTasksAppend` now (a) accepts `--quick-id`/`--slug`/`--directory`
// to render the canonical row, and (b) passes `{ resync: false }`. Per
// ADR-3180 Decision 4(b) / epic #3473 B7, the two CLI-level tests below drive
// the real `gsd-tools quick-tasks-append` subcommand and assert on ITS
// emitted output / the STATE.md it writes — not on `appendQuickTaskRow`'s
// return value alone, which a helper-only test would leave unproven at the
// consumer boundary.
describe('appendQuickTaskRow quickId widening (#3356 defect 1, unit)', () => {
  const emptyState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  test('a supplied quickId renders in the `#` cell instead of the positional ordinal', () => {
    const result = appendQuickTaskRow(emptyState, {
      description: 'Arreglar quick-tasks-append',
      date: '2026-08-11',
      commit: '0d3c644',
      quickId: '260811-gfl',
      directory: '[260811-gfl-arreglar-quick-tasks-append](./quick/260811-gfl-arreglar-quick-tasks-append/)',
    });
    assert.equal(result.ok, true);
    assert.equal(
      result.value.row,
      '| 260811-gfl | Arreglar quick-tasks-append | 2026-08-11 | 0d3c644 | [260811-gfl-arreglar-quick-tasks-append](./quick/260811-gfl-arreglar-quick-tasks-append/) |',
    );
  });

  test('omitting quickId keeps the pre-existing ordinal + \'—\' Directory fallback (fast.md, #2133, unchanged)', () => {
    const result = appendQuickTaskRow(emptyState, {
      description: 'no id supplied',
      date: '2026-08-11',
      commit: 'abc1234',
    });
    assert.equal(result.ok, true);
    assert.ok(result.value.row.startsWith('| 1 | no id supplied |'), `expected the ordinal fallback, got: ${result.value.row}`);
    assert.ok(result.value.row.endsWith('| — |'), `expected the '—' Directory fallback, got: ${result.value.row}`);
  });
});

describe('CLI: quick-tasks-append (#3356)', () => {
  const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');

  /** Minimal STATE.md with a Quick Tasks table and a curated progress block. */
  function writeState(tmpDir, totalPhases) {
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '---',
      'progress:',
      `  total_phases: ${totalPhases}`,
      '  completed_phases: 3',
      '  total_plans: ' + totalPhases,
      '  completed_plans: 3',
      '  percent: 12',
      '---',
      '',
      '### Blockers/Concerns',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '',
    ].join('\n'));
  }

  test('defect 1: --quick-id/--slug produce the canonical quick.md Step 7c row shape', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    writeState(tmpDir, 25);

    const r = runGsdTools(
      ['quick-tasks-append', '--task', 'Fix thing', '--quick-id', '260811-gfl', '--slug', 'fix-thing'],
      tmpDir,
    );
    assert.ok(r.success, `quick-tasks-append should succeed: ${r.error}`);
    const out = JSON.parse(r.output);

    assert.ok(out.row.startsWith('| 260811-gfl | Fix thing |'), `expected the '#' cell to carry the quick id, got: ${out.row}`);
    assert.ok(
      out.row.endsWith('| [260811-gfl-fix-thing](./quick/260811-gfl-fix-thing/) |'),
      `expected the canonical directory permalink, got: ${out.row}`,
    );

    const stateContent = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    assert.ok(stateContent.includes('| 260811-gfl | Fix thing |'), 'STATE.md itself must carry the same canonical row');
  });

  /** STATE.md variant whose Quick Tasks table already has a Status column. */
  function writeStateWithStatus(tmpDir, totalPhases) {
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), [
      '---',
      'progress:',
      `  total_phases: ${totalPhases}`,
      '  completed_phases: 3',
      '  total_plans: ' + totalPhases,
      '  completed_plans: 3',
      '  percent: 12',
      '---',
      '',
      '### Blockers/Concerns',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Status | Directory |',
      '|---|-------------|------|--------|--------|-----------|',
      '',
    ].join('\n'));
  }

  test('#4906 Phase 3 (#4958): --status writes the Status column for quick.md VALIDATE_MODE rows', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    writeStateWithStatus(tmpDir, 25);

    const r = runGsdTools(
      ['quick-tasks-append', '--task', 'Fix thing', '--quick-id', '260811-gfl', '--slug', 'fix-thing', '--status', 'PASS'],
      tmpDir,
    );
    assert.ok(r.success, `quick-tasks-append should succeed: ${r.error}`);
    const out = JSON.parse(r.output);

    assert.ok(out.row.includes('| PASS |'), `expected the Status cell to carry PASS, got: ${out.row}`);
    assert.ok(out.row.startsWith('| 260811-gfl | Fix thing |'), `expected the '#' cell to carry the quick id, got: ${out.row}`);

    const stateContent = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    assert.ok(stateContent.includes('| PASS |'), 'STATE.md itself must carry the Status cell');
  });

  test('bare --task (no id) keeps the fast.md-compatible ordinal + \'—\' row, unchanged', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    writeState(tmpDir, 25);

    const r = runGsdTools(['quick-tasks-append', '--task', 'Fix thing'], tmpDir);
    assert.ok(r.success, `quick-tasks-append should succeed: ${r.error}`);
    const out = JSON.parse(r.output);
    assert.ok(/^\| 1 \| Fix thing \| .* \| — \|$/.test(out.row), `expected the ordinal + em-dash fallback, got: ${out.row}`);
  });

  // #4905: none of these days is the real day. The first two put the local and
  // UTC calendar days on different dates, one zone behind UTC and one ahead of
  // it. The last two straddle local midnight in Copenhagen
  // (2026-06-30T22:00:00.000Z).
  const LOCAL_DAY_PINS = [
    { label: 'behind UTC: 2020-06-15T02:00Z is 21:00 the day before in Chicago', TZ: 'America/Chicago', nowMs: 1592186400000, day: '2020-06-14' },
    { label: 'ahead of UTC (the issue repro): 2026-06-30T22:30Z is 00:30 on 1 July in Copenhagen', TZ: 'Europe/Copenhagen', nowMs: 1782858600000, day: '2026-07-01' },
    { label: 'the last millisecond of the Copenhagen day', TZ: 'Europe/Copenhagen', nowMs: 1782856799999, day: '2026-06-30' },
    { label: 'the first millisecond of the next Copenhagen day', TZ: 'Europe/Copenhagen', nowMs: 1782856800000, day: '2026-07-01' },
  ];

  for (const pin of LOCAL_DAY_PINS) {
    test(`#4905: the Date column is the pinned local day — ${pin.label}`, (t) => {
      const tmpDir = createTempProject();
      t.after(() => cleanup(tmpDir));
      writeState(tmpDir, 25);

      const r = runGsdTools(['quick-tasks-append', '--task', 'Fix thing'], tmpDir, {
        GSD_TEST_MODE: '1', GSD_NOW_MS: String(pin.nowMs), TZ: pin.TZ,
      });
      assert.ok(r.success, `quick-tasks-append should succeed: ${r.error}`);
      const { row } = JSON.parse(r.output);
      assert.ok(row.startsWith(`| 1 | Fix thing | ${pin.day} |`), `expected the pinned local day ${pin.day}, got: ${row}`);
    });
  }

  // #5830: an over-long description is still written verbatim (no text is
  // shortened or dropped) but the result carries a warning. The limit is the
  // #2618 240-character todo-bullet bound; exit code stays 0.
  describe('#5830: description length warning', () => {
    const { QUICK_TASK_DESCRIPTION_MAX_CHARS } = require('../gsd-core/bin/lib/markdown-table.cjs');

    function appendTask(t, description, extraArgs = []) {
      const tmpDir = createTempProject();
      t.after(() => cleanup(tmpDir));
      writeState(tmpDir, 25);
      const r = runGsdTools(['quick-tasks-append', '--task', description, ...extraArgs], tmpDir);
      const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
      return { r, state };
    }

    test('the limit is 240 characters, matching #2618', () => {
      assert.equal(QUICK_TASK_DESCRIPTION_MAX_CHARS, 240);
    });

    // Parity: the Quick Tasks bound and the #2618 Pending Todos bullet cap
    // are one number (STATE_MD_ENTRY_MAX_CHARS). The second assertion is
    // behavioral, so it fails if init.cts ever stops capping at the shared
    // constant, not only if the exported names disagree.
    test('parity: the Quick Tasks bound equals the #2618 Pending Todos bullet cap', () => {
      const { STATE_MD_ENTRY_MAX_CHARS } = require('../gsd-core/bin/lib/state-md-schema.cjs');
      const { renderPendingTodosMarkdown } = require('../gsd-core/bin/lib/init.cjs');
      assert.equal(QUICK_TASK_DESCRIPTION_MAX_CHARS, STATE_MD_ENTRY_MAX_CHARS);
      const bullet = renderPendingTodosMarkdown([{
        created: '2026-09-01',
        area: 'api',
        title: 'x'.repeat(STATE_MD_ENTRY_MAX_CHARS * 2),
        path: '.planning/todos/pending/2026-09-01-x.md',
      }], stubProjectContext('/repo'));
      assert.equal(bullet.length, STATE_MD_ENTRY_MAX_CHARS, 'an over-long todo bullet is capped at the shared bound');
    });

    test('a long description warns, exits 0, and is stored verbatim', (t) => {
      const description = 'Long summary sentence. '.repeat(40).trim();
      assert.ok(description.length > 240, 'precondition: description exceeds the limit');
      const { r, state } = appendTask(t, description);
      assert.ok(r.success, `quick-tasks-append must still exit 0: ${r.error}`);
      const out = JSON.parse(r.output);
      assert.equal(out.ok, true);
      assert.equal(out.warnings.length, 1, `expected one warning, got ${JSON.stringify(out.warnings)}`);
      assert.ok(out.warnings[0].includes(String(description.length)), `warning must state the length: ${out.warnings[0]}`);
      assert.ok(out.warnings[0].includes('240'), `warning must state the limit: ${out.warnings[0]}`);
      assert.ok(out.row.includes(`| ${description} |`), 'the row carries the full description');
      assert.ok(state.includes(`| 1 | ${description} |`), 'STATE.md carries the full description, unshortened');
    });

    test('a short description produces no warning', (t) => {
      const { r } = appendTask(t, 'Fix thing');
      assert.ok(r.success, r.error);
      assert.deepEqual(JSON.parse(r.output).warnings, []);
    });

    test('boundary: 239 characters produces no warning', (t) => {
      const description = 'a'.repeat(239);
      const { r, state } = appendTask(t, description);
      assert.ok(r.success, r.error);
      assert.deepEqual(JSON.parse(r.output).warnings, []);
      assert.ok(state.includes(`| ${description} |`));
    });

    test('boundary: exactly 240 characters produces no warning', (t) => {
      const description = 'a'.repeat(240);
      const { r, state } = appendTask(t, description);
      assert.ok(r.success, r.error);
      assert.deepEqual(JSON.parse(r.output).warnings, []);
      assert.ok(state.includes(`| ${description} |`));
    });

    test('boundary: 241 characters warns and is stored verbatim', (t) => {
      const description = 'a'.repeat(241);
      const { r, state } = appendTask(t, description);
      assert.ok(r.success, r.error);
      const out = JSON.parse(r.output);
      assert.equal(out.warnings.length, 1);
      assert.ok(out.warnings[0].includes('241'), out.warnings[0]);
      assert.ok(state.includes(`| ${description} |`));
    });

    test('the length is measured on the description, not on its escaped cell', (t) => {
      // 240 characters, two of them `|`: the escaped cell is longer than 240,
      // the description itself is not.
      const description = 'a|b'.padEnd(239, 'c') + '|';
      assert.equal(description.length, 240);
      const { r } = appendTask(t, description);
      assert.ok(r.success, r.error);
      assert.deepEqual(JSON.parse(r.output).warnings, []);
    });

    // runGsdTools drops stderr on success, so the --raw cases go through the
    // process seam directly to keep both streams.
    function appendTaskRaw(t, description) {
      const { runNode } = require('./helpers/process-seam.cjs');
      const { TOOLS_PATH, SESSION_IDENTITY_ENV_KEYS } = require('./helpers.cjs');
      const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
      const tmpDir = createTempProject();
      t.after(() => cleanup(tmpDir));
      writeState(tmpDir, 25);
      const env = { ...process.env, ...Object.fromEntries(SESSION_IDENTITY_ENV_KEYS.map((k) => [k, ''])) };
      const r = runNode([TOOLS_PATH, 'quick-tasks-append', '--task', description, '--raw'], {
        cwd: tmpDir, env, timeoutMs: SEAM_DEFAULT_TIMEOUT_MS,
      });
      // Parse stdout as the row of the table it was appended to.
      const table = parseMarkdownTable([
        '| # | Description | Date | Commit | Directory |',
        '|---|-------------|------|--------|-----------|',
        r.stdout.trim(),
      ].join('\n'));
      assert.ok(table.ok, `stdout must be exactly one table row: ${JSON.stringify(r.stdout)}`);
      return { r, rows: table.value.rows };
    }

    test('--raw at 241 characters: stdout is the row alone, stderr carries the warning, exit 0', (t) => {
      const description = 'a'.repeat(241);
      const { r, rows } = appendTaskRaw(t, description);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]['#'], '1');
      assert.equal(rows[0].Description, description);
      assert.equal(rows[0].Directory, '—');
      const warningLines = r.stderr.split('\n').filter((l) => l.startsWith('⚠ quick-tasks-append:'));
      assert.equal(warningLines.length, 1, `expected one stderr warning, got ${JSON.stringify(r.stderr)}`);
      assert.ok(warningLines[0].includes('241'), warningLines[0]);
    });

    test('--raw at 240 characters: no stderr warning', (t) => {
      const description = 'a'.repeat(240);
      const { r, rows } = appendTaskRaw(t, description);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(rows[0].Description, description);
      assert.ok(!r.stderr.includes('quick-tasks-append:'), `unexpected stderr warning: ${JSON.stringify(r.stderr)}`);
    });
  });

  test('defect 2: a body-only append does not force a full progress re-derive — a curated total_phases divergent from disk survives', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    // Curated progress (25) deliberately diverges from what a fresh disk scan
    // would measure from the phases actually on disk (2) — the #3242 Bug A /
    // #3356 defect 2 shape: a real project whose rollup total does not match
    // this snapshot's own two phase dirs.
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-alpha'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '02-beta'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Phase 1: Alpha\n## Phase 2: Beta\n');
    writeState(tmpDir, 25);

    const r = runGsdTools(['quick-tasks-append', '--task', 'Fix thing'], tmpDir);
    assert.ok(r.success, `quick-tasks-append should succeed: ${r.error}`);

    const stateContent = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    const match = stateContent.match(/total_phases:\s*(\d+)/);
    assert.equal(
      match && match[1], '25',
      `a body-only Quick Tasks append must not re-derive progress.total_phases from disk; ` +
      `expected the curated 25 to survive, got: ${JSON.stringify(stateContent)}`,
    );
  });
});

// ─── findTableBySchema (#2242 review Fix 4) ────────────────────────────────────

describe('findTableBySchema', () => {
  test('finds a RoadmapProgress table that appears after other content, not under a "## Progress" heading', () => {
    const doc = [
      '# Roadmap',
      '',
      '## Overview',
      '',
      'Some prose describing the roadmap. No table here.',
      '',
      '## Milestone v1.0: Test',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- | --- |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
      '| 2. Beta | 1/2 | In Progress | |',
    ].join('\n');

    const table = findTableBySchema(doc, 'RoadmapProgress');
    assert.notEqual(table, null);
    assert.deepEqual(table.columns, ['Phase', 'Plans Complete', 'Status', 'Completed']);
    assert.equal(table.rows.length, 2);
    assert.equal(table.rows[0]['Phase'], '1. Alpha');
  });

  test('finds a RoadmapProgress table that is not the first table in the document', () => {
    const doc = [
      '# Roadmap',
      '',
      '## Legend',
      '',
      '| Symbol | Meaning |',
      '| --- | --- |',
      '| ✅ | Done |',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- | --- |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
    ].join('\n');

    const table = findTableBySchema(doc, 'RoadmapProgress');
    assert.notEqual(table, null);
    assert.equal(table.rows.length, 1);
    assert.equal(table.rows[0]['Phase'], '1. Alpha');
  });

  test('returns null when no table matches the given schema', () => {
    const doc = [
      '# Roadmap',
      '',
      '| Symbol | Meaning |',
      '| --- | --- |',
      '| ✅ | Done |',
    ].join('\n');

    assert.equal(findTableBySchema(doc, 'RoadmapProgress'), null);
  });

  test('returns null for non-string input', () => {
    assert.equal(findTableBySchema(undefined, 'RoadmapProgress'), null);
  });
});

// ─── findTableWithColumns (#2242: column-order/count-invariant reader seam) ──

describe('findTableWithColumns', () => {
  test('finds a table whose header has the required columns in shuffled order, plus extra/injected columns', () => {
    const doc = [
      '## Progress',
      '',
      '| Status | Foo | Phase | Plans Complete | Completed |',
      '| --- | --- | --- | --- | --- |',
      '| Complete | x | 1. Alpha | 2/2 | ✅ |',
      '| In Progress | x | 2. Beta | 1/2 | |',
    ].join('\n');

    const table = findTableWithColumns(doc, ['Phase', 'Plans Complete', 'Status', 'Completed']);
    assert.notEqual(table, null);
    assert.deepEqual(table.columns, ['Status', 'Foo', 'Phase', 'Plans Complete', 'Completed']);
    assert.equal(table.rows.length, 2);
    assert.equal(table.rows[0]['Phase'], '1. Alpha');
    assert.equal(table.rows[0]['Status'], 'Complete');
    assert.equal(table.rows[1]['Plans Complete'], '1/2');
  });

  test('returns null when a required column is absent from every table header', () => {
    const doc = [
      '## Progress',
      '',
      '| Phase | Owner | Completed |',
      '| --- | --- | --- |',
      '| 1. Alpha | jo | ✅ |',
    ].join('\n');

    assert.equal(findTableWithColumns(doc, ['Phase', 'Plans Complete', 'Status', 'Completed']), null);
  });

  test('returns null for non-string input', () => {
    assert.equal(findTableWithColumns(undefined, ['Phase']), null);
  });
});

// ─── updateTableCell (ADR-2143 §7 formatting-preserving cell write) ──────────

describe('updateTableCell', () => {
  const fourCol = [
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|-----------------|--------|-----------|',
    '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
    '| 2. Beta  | 1/2 | In Progress |            |',
  ].join('\n');

  const fiveCol = [
    '| Phase | Milestone | Plans Complete | Status | Completed |',
    '|-------|-----------|-----------------|--------|-----------|',
    '| 1. Alpha | v1.0 | 2/2 | Complete    | 2026-01-01 |',
    '| 2. Beta  | v1.0 | 1/2 | In Progress |            |',
  ].join('\n');

  test('single-cell update leaves every other byte of the table identical', () => {
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    const result = updateTableCell(fourCol, byPhase, 'Status', ' Complete    ');
    assert.equal(result.ok, true);

    // Every line except the touched row's Status cell must be byte-identical.
    const beforeLines = fourCol.split('\n');
    const afterLines = result.value.split('\n');
    assert.equal(afterLines.length, beforeLines.length);
    assert.equal(afterLines[0], beforeLines[0], 'header must be untouched');
    assert.equal(afterLines[1], beforeLines[1], 'delimiter row must be untouched');
    assert.equal(afterLines[2], beforeLines[2], 'unrelated data row must be untouched');
    assert.equal(
      afterLines[3],
      '| 2. Beta  | 1/2 | Complete    |            |',
      'only the Status cell text changed, all padding/other cells preserved',
    );

    // Re-parsing still yields a valid, name-addressable table.
    const reparsed = parseMarkdownTable(result.value);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows[1]['Status'], 'Complete');
    assert.equal(reparsed.value.rows[0]['Status'], 'Complete', 'row 0 (untouched) keeps its own value');
  });

  test('function transformer receives the CURRENT trimmed cell value and its return is spliced verbatim', () => {
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    let seenCurrent = null;
    const result = updateTableCell(fourCol, byPhase, 'Completed', (current) => {
      seenCurrent = current;
      return /^\d{4}-\d{2}-\d{2}$/.test(current) ? ' NEW-DATE ' : current;
    });
    assert.equal(result.ok, true);
    assert.equal(seenCurrent, '2026-01-01');
    assert.ok(result.value.includes('NEW-DATE'));
    // The other row's Completed cell (blank) is untouched.
    assert.ok(result.value.includes('| 2. Beta  | 1/2 | In Progress |            |'));
  });

  test('unknown column returns {ok:false} without mutating anything', () => {
    const result = updateTableCell(fourCol, () => true, 'Nonexistent', 'x');
    assert.equal(result.ok, false);
    assert.match(result.reason, /unknown column/);
  });

  test('no matching row returns {ok:false}', () => {
    const result = updateTableCell(fourCol, (row) => row['Phase'] === 'does not exist', 'Status', 'x');
    assert.equal(result.ok, false);
    assert.match(result.reason, /no matching row/);
  });

  test('no table found returns {ok:false} (delegates parseMarkdownTable\'s reason)', () => {
    const result = updateTableCell('just some prose, no table here', () => true, 'Status', 'x');
    assert.equal(result.ok, false);
    assert.match(result.reason, /no table found/);
  });

  test('#3255: reaches a later table when the first table lacks the requested column', () => {
    // A ## Traceability section holding a phase-summary table (no Status) ABOVE
    // the requirement table (with Status). The prior code bound to the FIRST
    // table and returned 'unknown column: Status' without ever reaching the
    // requirement table, so requirements.mark-complete left the row at Pending.
    const multiTable = [
      '| Phase | Name | Requirements |',
      '|-------|------|--------------|',
      '| 1 | Portal Spec | 4 (PORTAL-01..04) |',
      '',
      '| Requirement | Phase | Status |',
      '|-------------|-------|--------|',
      '| AUTHZ-02 | Phase 02.2 | Pending |',
    ].join('\n');
    const byReq = (row) => (Object.values(row)[0] ?? '').trim().toLowerCase() === 'authz-02';
    const result = updateTableCell(multiTable, byReq, 'Status', ' Complete ');

    assert.equal(result.ok, true, `expected ok:true (should reach the requirement table); got: ${result && result.reason}`);
    assert.ok(result.value.includes('| Phase | Name | Requirements |'), 'first (summary) table header untouched');
    assert.ok(result.value.includes('| 1 | Portal Spec | 4 (PORTAL-01..04) |'), 'first (summary) data row untouched');
    assert.ok(/AUTHZ-02 \| Phase 02\.2 \| Complete/.test(result.value), 'second table Status cell flipped Pending → Complete');
  });

  test('5-column milestone table: Milestone cell and other columns stay byte-identical', () => {
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(fiveCol, byPhase, 'Plans Complete', ' 2/2 ');
    assert.equal(result.ok, true);
    const lines = result.value.split('\n');
    assert.equal(lines[0], fiveCol.split('\n')[0]);
    assert.equal(lines[1], fiveCol.split('\n')[1]);
    assert.equal(lines[3], fiveCol.split('\n')[3], 'row 2 (Beta) is fully untouched');
    assert.ok(lines[2].includes('v1.0'), 'Milestone cell preserved');
    assert.ok(lines[2].includes('Complete    '), 'Status cell preserved verbatim');
  });

  test('CRLF line endings are preserved (no mixed EOL introduced)', () => {
    const crlfTable = fourCol.replace(/\n/g, '\r\n');
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    const result = updateTableCell(crlfTable, byPhase, 'Status', ' Complete    ');
    assert.equal(result.ok, true);
    assert.ok(!/(?<!\r)\n/.test(result.value), 'no bare \\n introduced');
    assert.ok(result.value.includes('\r\n'));
    const reparsed = parseMarkdownTable(result.value);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows[1]['Status'], 'Complete');
  });

  test('match receives (row, index) — index is the 0-based DATA-row position', () => {
    const seenIndices = [];
    updateTableCell(fourCol, (row, i) => { seenIndices.push(i); return i === 1; }, 'Status', ' Complete    ');
    assert.deepEqual(seenIndices, [0, 1]);
  });

  // ─── Ragged-tolerance (#2245 review Fix 2) ──────────────────────────────────
  // A single sibling row whose cell count doesn't match the header must never
  // abort the whole write — updateTableCell does its own header→column→
  // per-row scan and no longer gates on parseMarkdownTable(tableText).ok.

  test('a ragged SIBLING row (extra cell) does not block updating a well-formed row', () => {
    const raggedSibling = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
      '| 2. Beta  | 1/2 | In Progress |            | extra |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(raggedSibling, byPhase, 'Status', ' Complete    ');
    assert.equal(result.ok, true, `expected the ragged sibling not to block the write, got ${JSON.stringify(result)}`);
    // The ragged row itself is untouched, byte-for-byte.
    assert.ok(result.value.includes('| 2. Beta  | 1/2 | In Progress |            | extra |'));
  });

  test('a ragged SIBLING row (missing cell) does not block updating a well-formed row', () => {
    const raggedSibling = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 2. Beta  | 1/2 | In Progress |',
      '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(raggedSibling, byPhase, 'Status', ' Complete    ');
    assert.equal(result.ok, true, `expected the ragged sibling not to block the write, got ${JSON.stringify(result)}`);
    assert.ok(result.value.includes('| 2. Beta  | 1/2 | In Progress |'));
    assert.ok(result.value.includes('| 1. Alpha | 2/2 | Complete    | 2026-01-01 |'));
  });

  test('a row matching on content but too short to physically contain the target column is skipped, not selected', () => {
    // The Beta row matches `byPhase` but has only 3 cells — no "Completed" cell
    // to splice into. It must be skipped (not selected) rather than erroring or
    // splicing garbage; a LATER well-formed row for the same match predicate
    // (here none exists) would still be reachable.
    const shortRow = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 2. Beta  | 1/2 | In Progress |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    const result = updateTableCell(shortRow, byPhase, 'Completed', ' 2026-01-01 ');
    assert.equal(result.ok, false);
    assert.match(result.reason, /no matching row/);
  });

  // BOUNDARY coverage (limit-1 / limit / limit+1): a data row's cell count
  // relative to the 4-column header must never gate the write — only whether
  // the TARGET column is physically present in the matched row does.
  test('boundary: limit-1 (3-cell row, one short of 4 columns) still updates a present column', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 1. Alpha | 2/2 | Complete |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(src, byPhase, 'Status', ' In Progress ');
    assert.equal(result.ok, true);
    assert.ok(result.value.includes('| 1. Alpha | 2/2 | In Progress |'));
  });

  test('boundary: limit (4-cell row, exactly matching 4 columns) updates normally', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 1. Alpha | 2/2 | Complete | 2026-01-01 |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(src, byPhase, 'Completed', ' 2026-02-02 ');
    assert.equal(result.ok, true);
    assert.ok(result.value.includes('| 1. Alpha | 2/2 | Complete | 2026-02-02 |'));
  });

  test('boundary: limit+1 (5-cell row, one over 4 columns) still updates a present column, extra cell ignored', () => {
    const src = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 1. Alpha | 2/2 | Complete | 2026-01-01 | extra |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = updateTableCell(src, byPhase, 'Plans Complete', ' 3/3 ');
    assert.equal(result.ok, true);
    assert.ok(result.value.includes('| 1. Alpha | 3/3 | Complete | 2026-01-01 | extra |'));
  });

  test('newValue as a no-op-probe function reports ok:true and the current (trimmed) value', () => {
    // The callback receives the CURRENT value already trimmed/unescaped (same
    // contract as `match`'s row argument) — returning it verbatim reproduces
    // the semantic value (re-parses to the same trimmed cell text) but is NOT
    // required to reproduce the original cell's raw padding, since the
    // callback never sees that padding. This is the documented, pre-existing
    // contract (unchanged by the #2245 ragged-tolerance rewrite) — it lets a
    // caller probe "does a row match, and what's its current value" via a
    // single updateTableCell call without a separate read-only lookup.
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    let seenCurrent = null;
    const result = updateTableCell(fourCol, byPhase, 'Status', (current) => {
      seenCurrent = current;
      return current;
    });
    assert.equal(result.ok, true);
    assert.equal(seenCurrent, 'In Progress');
    const reparsed = parseMarkdownTable(result.value);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows[1]['Status'], 'In Progress', 'the probed value round-trips to the same trimmed cell text');
  });
});

// ─── deleteTableRow (ADR-2143 §7 row-removal sibling of updateTableCell) ────

describe('deleteTableRow', () => {
  const fourCol = [
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|-----------------|--------|-----------|',
    '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
    '| 2. Beta  | 1/2 | In Progress |            |',
    '| 3. Gamma | 0/2 | Planned     |            |',
  ].join('\n');

  test('deletes only the matched row; header/delimiter/other rows byte-preserved', () => {
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    const result = deleteTableRow(fourCol, byPhase);
    assert.equal(result.ok, true);

    const beforeLines = fourCol.split('\n');
    const afterLines = result.value.split('\n');
    assert.equal(afterLines.length, beforeLines.length - 1, 'exactly one line removed');
    assert.equal(afterLines[0], beforeLines[0], 'header must be untouched');
    assert.equal(afterLines[1], beforeLines[1], 'delimiter row must be untouched');
    assert.equal(afterLines[2], beforeLines[2], 'row 0 (Alpha) untouched');
    assert.equal(afterLines[3], beforeLines[4], 'row 2 (Gamma) untouched, now shifted up');
    assert.ok(!result.value.includes('2. Beta'), 'the matched row is gone');

    const reparsed = parseMarkdownTable(result.value);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows.length, 2);
  });

  test('surrounding prose (before header, after last row) is preserved byte-for-byte', () => {
    const withProse = [
      'Some intro prose.',
      '',
      fourCol,
      '',
      'Some trailing prose.',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = deleteTableRow(withProse, byPhase);
    assert.equal(result.ok, true);
    assert.ok(result.value.startsWith('Some intro prose.\n\n'), 'leading prose preserved');
    assert.ok(result.value.endsWith('\nSome trailing prose.'), 'trailing prose preserved');
    assert.ok(!result.value.includes('1. Alpha'), 'matched row gone');
    assert.ok(result.value.includes('2. Beta'), 'sibling row preserved');
    assert.ok(result.value.includes('3. Gamma'), 'sibling row preserved');
  });

  test('a ragged SIBLING row (extra cell) is tolerated and does not block deleting a well-formed row', () => {
    const raggedSibling = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
      '| 2. Beta  | 1/2 | In Progress |            | extra |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = deleteTableRow(raggedSibling, byPhase);
    assert.equal(result.ok, true, `expected the ragged sibling not to block the delete, got ${JSON.stringify(result)}`);
    assert.ok(!result.value.includes('1. Alpha'));
    assert.ok(result.value.includes('| 2. Beta  | 1/2 | In Progress |            | extra |'), 'ragged sibling untouched');
  });

  test('a ragged SIBLING row (missing cell) is tolerated and does not block deleting the target row', () => {
    const raggedSibling = [
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|-----------------|--------|-----------|',
      '| 2. Beta  | 1/2 | In Progress |',
      '| 1. Alpha | 2/2 | Complete    | 2026-01-01 |',
    ].join('\n');
    const byPhase = (row) => row['Phase'].trim() === '1. Alpha';
    const result = deleteTableRow(raggedSibling, byPhase);
    assert.equal(result.ok, true, `expected the ragged sibling not to block the delete, got ${JSON.stringify(result)}`);
    assert.ok(result.value.includes('| 2. Beta  | 1/2 | In Progress |'), 'ragged sibling preserved verbatim');
    assert.ok(!result.value.includes('1. Alpha'));
  });

  test('no matching row returns {ok:false}', () => {
    const result = deleteTableRow(fourCol, (row) => row['Phase'] === 'does not exist');
    assert.equal(result.ok, false);
    assert.match(result.reason, /no matching row/);
  });

  test('no table found returns {ok:false}', () => {
    const result = deleteTableRow('just some prose, no table here', () => true);
    assert.equal(result.ok, false);
    assert.match(result.reason, /no table found/);
  });

  test('match receives (row, index) — index is the 0-based DATA-row position', () => {
    const seenIndices = [];
    deleteTableRow(fourCol, (row, i) => { seenIndices.push(i); return i === 1; });
    assert.deepEqual(seenIndices, [0, 1]);
  });

  test('CRLF line endings are preserved (no mixed EOL introduced), including the deleted row\'s own CRLF', () => {
    const crlfTable = fourCol.replace(/\n/g, '\r\n');
    const byPhase = (row) => row['Phase'].trim() === '2. Beta';
    const result = deleteTableRow(crlfTable, byPhase);
    assert.equal(result.ok, true);
    assert.ok(!/(?<!\r)\n/.test(result.value), 'no bare \\n introduced');
    assert.ok(result.value.includes('\r\n'));
    const reparsed = parseMarkdownTable(result.value);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows.length, 2);
    assert.equal(reparsed.value.rows[0]['Phase'], '1. Alpha');
    assert.equal(reparsed.value.rows[1]['Phase'], '3. Gamma');
  });

  test('deleting the LAST row (no trailing EOL after it) still works and leaves no dangling newline', () => {
    const noTrailingEol = fourCol; // fourCol's last line has no trailing \n
    const byPhase = (row) => row['Phase'].trim() === '3. Gamma';
    const result = deleteTableRow(noTrailingEol, byPhase);
    assert.equal(result.ok, true);
    assert.ok(result.value.endsWith('In Progress |            |'), 'ends right after the new last row, no dangling newline');
    assert.ok(!result.value.includes('3. Gamma'));
  });

  test('first-cell-value match works for a COMPACT unpadded row (no spaces around pipes)', () => {
    const compact = [
      '|Phase|Plans Complete|Status|Completed|',
      '|---|---|---|---|',
      '|1|Foo|0/2|Planned|',
      '|3|Foo|0/2|Planned|',
      '|4|Foo|0/2|Planned|',
    ].join('\n');
    const byFirstCell = (row) => (Object.values(row)[0] ?? '').trim() === '3';
    const result = deleteTableRow(compact, byFirstCell);
    assert.equal(result.ok, true, `expected the compact row to match, got ${JSON.stringify(result)}`);
    assert.ok(!result.value.includes('|3|Foo|0/2|Planned|'), 'the compact matched row is gone');
    assert.ok(result.value.includes('|1|Foo|0/2|Planned|'), 'sibling row 1 preserved');
    assert.ok(result.value.includes('|4|Foo|0/2|Planned|'), 'sibling row 4 preserved');
  });
});

// ─── PARITY / DRIFT guard: registry <-> template/workflow source files ───────

describe('TABLE_SCHEMAS parity: registry headers must appear verbatim in their source templates', () => {
  /**
   * Build the `| a | b | c |` header line for a variant and assert the given
   * source file contains it verbatim (whitespace around pipes normalized so
   * template formatting quirks don't cause false failures).
   *
   * Delegates header-building and normalization to `buildHeader`/`normalize`
   * from scripts/lint-table-schema-drift.cjs — the SAME logic the standalone
   * `lint:table-schema-drift` check runs — rather than re-implementing it
   * here, so the two can never silently diverge (ADR-2143 §3
   * Generative-Fix-Divergence guard, applied to the guard itself).
   */
  function assertHeaderInFile(relPath, variant) {
    const fullPath = path.join(ROOT, relPath);
    const content = fs.readFileSync(fullPath, 'utf8'); // allow-test-rule: source-text-is-the-product — template/registry parity (#2242)
    const expectedHeader = buildHeader(variant);
    const normalizedExpected = normalize(expectedHeader);
    const found = content
      .split(/\r?\n/)
      .some((line) => normalize(line) === normalizedExpected);
    assert.ok(
      found,
      `expected header ${JSON.stringify(expectedHeader)} to appear verbatim in ${relPath}`,
    );
  }

  test('RoadmapProgress variants appear in gsd-core/templates/roadmap.md', () => {
    for (const variant of TABLE_SCHEMAS.RoadmapProgress) {
      assertHeaderInFile('gsd-core/templates/roadmap.md', variant);
    }
  });

  test('RequirementsTraceability variant appears in gsd-core/templates/requirements.md', () => {
    for (const variant of TABLE_SCHEMAS.RequirementsTraceability) {
      assertHeaderInFile('gsd-core/templates/requirements.md', variant);
    }
  });

  test('QuickTasks variants appear in gsd-core/workflows/quick.md', () => {
    for (const variant of TABLE_SCHEMAS.QuickTasks) {
      assertHeaderInFile('gsd-core/workflows/quick.md', variant);
    }
  });

  test('Security variants appear in gsd-core/templates/SECURITY.md', () => {
    for (const variant of TABLE_SCHEMAS.Security) {
      assertHeaderInFile('gsd-core/templates/SECURITY.md', variant);
    }
  });
});

// ─── Quick Tasks heading tolerance (#3860) ────────────────────────────────────

describe('Quick Tasks heading tolerance (#3860)', () => {
  // Byte-identical table body to the bare-heading control — only the heading
  // suffix differs, which is exactly the reporter's isolation.
  const suffixedState = [
    '# STATE',
    '',
    '### Quick Tasks Completed (v1.1+)',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  const multiMilestoneState = [
    '# STATE',
    '',
    '### Quick Tasks Completed (v1.1+)',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 250101-abc | first v1.1 task | 2025-01-01 | 0123abc | [dir](./quick/250101-abc/) |',
    '',
    '### Quick Tasks Completed (v1.0)',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 1 | legacy v1.0 task | 2024-06-01 | old1234 | — |',
  ].join('\n');

  // v1.0 first in document order with a LEGACY (unrecognized) schema — the
  // usable v1.1+ table below it must not be shadowed (#3860 "worth deciding
  // deliberately rather than inheriting from document order").
  const legacyFirstState = [
    '# STATE',
    '',
    '### Quick Tasks Completed (v1.0)',
    '',
    '| Date | Slug | Scope | Artifacts |',
    '|------|------|-------|-----------|',
    '| 2024-06-01 | old | full | — |',
    '',
    '### Quick Tasks Completed (v1.1+)',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
  ].join('\n');

  test('appendQuickTaskRow locates a milestone-suffixed heading', () => {
    const result = appendQuickTaskRow(suffixedState, {
      description: 'probe',
      date: '2026-08-25',
      commit: 'deadbee',
    });
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    assert.ok(result.value.content.includes('| 2 | probe | 2026-08-25 | deadbee | — |'));
    assert.ok(result.value.content.includes('### Quick Tasks Completed (v1.1+)'), 'the suffixed heading itself is untouched');
  });

  test('resetQuickTaskRows clears a milestone-suffixed heading', () => {
    const result = resetQuickTaskRows(suffixedState);
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    assert.equal(result.value.cleared, 1);
    assert.ok(!result.value.content.includes('fix typo'));
    assert.ok(result.value.content.includes('### Quick Tasks Completed (v1.1+)'));
  });

  test('bare "Quick Tasks Completedness" is NOT matched (word boundary holds)', () => {
    const notQuick = suffixedState.replace(
      '### Quick Tasks Completed (v1.1+)',
      '### Quick Tasks Completedness (v1.1+)',
    );
    const result = appendQuickTaskRow(notQuick, { description: 'x', date: '2026-08-25', commit: 'abc' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, QUICK_TASKS_SECTION_ABSENT, 'a different section name must still be absent');
  });

  test('multiple milestone sections: appends to the one holding the canonical table', () => {
    const result = appendQuickTaskRow(multiMilestoneState, {
      description: 'second v1.1 task',
      date: '2025-02-02',
      commit: '0456def',
    });
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    assert.ok(result.value.content.includes('second v1.1 task'));
    const v11 = result.value.content.indexOf('### Quick Tasks Completed (v1.1+)');
    const v10 = result.value.content.indexOf('### Quick Tasks Completed (v1.0)');
    assert.ok(
      result.value.content.indexOf('second v1.1 task') > v11 && result.value.content.indexOf('second v1.1 task') < v10,
      'the row lands in the v1.1+ section (the one whose table matched the canonical schema), not the v1.0 section'
    );
    assert.ok(
      result.value.content.includes('| 1 | legacy v1.0 task | 2024-06-01 | old1234 | — |'),
      'the v1.0 row is present byte-identical (only the v1.1+ table gained a row)'
    );
  });

  test('a legacy-schema section first in document order does not shadow a usable one', () => {
    const result = appendQuickTaskRow(legacyFirstState, {
      description: 'new task',
      date: '2026-08-25',
      commit: 'deadbee',
    });
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    assert.ok(
      result.value.content.includes('| 2 | new task | 2026-08-25 | deadbee | — |'),
      'appends to the v1.1+ canonical table below the legacy v1.0 one'
    );
    assert.ok(!result.value.content.includes('unrecognized'), 'no schema complaint when a usable section exists');
  });

  test('when NO matching section is usable, the error names the real problem (first section\'s)', () => {
    const onlyLegacy = legacyFirstState.slice(0, legacyFirstState.indexOf('### Quick Tasks Completed (v1.1+)'));
    const result = appendQuickTaskRow(onlyLegacy, { description: 'x', date: '2026-08-25', commit: 'abc' });
    assert.equal(result.ok, false);
    assert.ok(
      result.reason.includes('unrecognized Quick Tasks schema'),
      `the failure must describe the legacy table, not claim the section is absent; got: ${result.reason}`
    );
  });

  test('#3860 review: a later ## Deferred Items pipe table is NOT the splice target', () => {
    // The canonical STATE.md layout (templates/state.md + workflows/quick.md)
    // puts a pipe table AFTER the Quick Tasks section. A section-body
    // collection that only stops at the next matching heading would swallow
    // it, and the append's last-table-line scan would splice the quick-task
    // row into the Deferred Items table.
    const canonicalLayout = [
      '# STATE',
      '',
      '### Quick Tasks Completed (v1.1+)',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
      '',
      '### Blockers/Concerns',
      'None',
      '',
      '## Deferred Items',
      '',
      '| Category | Item | Status | Deferred At | Milestone |',
      '|----------|------|--------|-------------|-----------|',
      '| scope | extra thing | deferred | 2026-01-02 | v1.1 |',
      '',
    ].join('\n');
    const result = appendQuickTaskRow(canonicalLayout, {
      description: 'probe',
      date: '2026-08-25',
      commit: 'deadbee',
    });
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    const content = result.value.content;
    const quickRow = '| 2 | probe | 2026-08-25 | deadbee | — |';
    assert.ok(content.includes(quickRow), 'the new row exists');
    assert.ok(
      content.indexOf(quickRow) < content.indexOf('## Deferred Items'),
      'the row lands INSIDE the Quick Tasks table, before the Deferred Items section'
    );
    assert.ok(
      content.includes('| scope | extra thing | deferred | 2026-01-02 | v1.1 |'),
      'the Deferred Items table is byte-identical (no row spliced after its last line)'
    );
    const deferred = content.slice(content.indexOf('## Deferred Items'));
    assert.ok(!deferred.includes(quickRow), 'the Deferred Items section contains no quick-task row');
  });

  test('#3860 convention: several schema-valid sections — document order (newest-on-top) wins', () => {
    // The archive flow preserves a recognized header-only table under the old
    // heading (workflows/complete-milestone.md), so both sections can be
    // schema-valid. This layer has no active-milestone signal; the pinned
    // tie-break is document order — first section — matching the issue's own
    // newest-on-top layout.
    const bothValid = [
      '# STATE',
      '',
      '### Quick Tasks Completed (v1.1+)',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 1 | current task | 2026-01-01 | abc1234 | — |',
      '',
      '### Quick Tasks Completed (v1.0)',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 99 | archived task | 2025-01-01 | old1234 | — |',
    ].join('\n');
    const result = appendQuickTaskRow(bothValid, {
      description: 'new task',
      date: '2026-08-25',
      commit: 'deadbee',
    });
    assert.equal(result.ok, true, `reason: ${result.reason}`);
    const v11 = result.value.content.indexOf('### Quick Tasks Completed (v1.1+)');
    const v10 = result.value.content.indexOf('### Quick Tasks Completed (v1.0)');
    assert.ok(
      result.value.content.indexOf('| 2 | new task | 2026-08-25 | deadbee | — |') > v11
        && result.value.content.indexOf('| 2 | new task | 2026-08-25 | deadbee | — |') < v10,
      'the row lands in the FIRST (newest-on-top) section'
    );
  });
});

// ─── resetQuickTaskRows (#2142) ─────────────────────────────────────────────

describe('resetQuickTaskRows (#2142)', () => {
  const noStatusState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
    '| 2 | bump version | 2026-01-02 | def5678 | — |',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  const withStatusState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Status | Directory |',
    '|---|-------------|------|--------|--------|-----------|',
    '| 1 | fix typo | 2026-01-01 | abc1234 | Pass | — |',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  const emptyNoStatusState = [
    '# STATE',
    '',
    '### Quick Tasks Completed',
    '',
    '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|',
    '',
    '### Blockers/Concerns',
    'None',
  ].join('\n');

  test('reset clears all rows in a 5-col no-status table; header/delimiter byte-identical, variant no-status, cleared=2', () => {
    const beforeLines = noStatusState.split('\n');
    const result = resetQuickTaskRows(noStatusState);
    assert.equal(result.ok, true);
    assert.equal(result.value.cleared, 2);
    assert.equal(result.value.variant, 'no-status');

    const afterLines = result.value.content.split('\n');
    assert.equal(afterLines[4], beforeLines[4], 'header row byte-identical');
    assert.equal(afterLines[5], beforeLines[5], 'delimiter row byte-identical');
    assert.ok(!result.value.content.includes('fix typo'));
    assert.ok(!result.value.content.includes('bump version'));

    const section = result.value.content.split('### Blockers/Concerns')[0];
    const reparsed = parseMarkdownTable(section);
    assert.equal(reparsed.ok, true);
    assert.equal(reparsed.value.rows.length, 0);
  });

  test('reset preserves the 6-col with-status header; variant with-status', () => {
    const result = resetQuickTaskRows(withStatusState);
    assert.equal(result.ok, true);
    assert.equal(result.value.variant, 'with-status');
    assert.equal(result.value.cleared, 1);
    assert.ok(!result.value.content.includes('fix typo'));

    const headerLine = withStatusState.split('\n')[4];
    assert.ok(result.value.content.includes(headerLine), 'the 6-col header must survive verbatim');
  });

  test('reset is a no-op on an already-empty Quick Tasks table', () => {
    const result = resetQuickTaskRows(emptyNoStatusState);
    assert.equal(result.ok, true);
    assert.equal(result.value.cleared, 0);
    assert.equal(result.value.content, emptyNoStatusState, 'content must be byte-identical when there were zero rows');
  });

  test('a refusal shows a heading or a column name with a direction override escaped', () => {
    const header = ['| # | Description | Date | Commit | Directory |', '|---|---|---|---|---|'];
    const twoTables = [
      '# STATE', '', '### Quick Tasks Completed (v1.1\u202e)', '', ...header, '| 1 | ragged |', '',
      '### Quick Tasks Completed (v1.0\u202e)', '', ...header, '| 1 | a | 2026-01-01 | abc | — |', '',
    ].join('\n');
    const oddColumn = ['# STATE', '', '### Quick Tasks Completed', '', '| # | Thi\u202eng | When |', '|---|---|---|', '| 1 | a | b |', ''].join('\n');
    const { pruneQuickTaskRows } = require('../gsd-core/bin/lib/markdown-table.cjs');
    for (const [label, result, shown] of [
      ['prune, two headings', pruneQuickTaskRows(twoTables, 0), ['"Quick Tasks Completed (v1.1\\u202e)"', '"Quick Tasks Completed (v1.0\\u202e)"']],
      ['reset, two headings', resetQuickTaskRows(twoTables), ['"Quick Tasks Completed (v1.1\\u202e)"', '"Quick Tasks Completed (v1.0\\u202e)"']],
      ['prune, column', pruneQuickTaskRows(oddColumn, 0), ['columns: # | Thi\\u202eng | When']],
      ['reset, column', resetQuickTaskRows(oddColumn), ['columns: # | Thi\\u202eng | When']],
      ['append, column', appendQuickTaskRow(oddColumn, { description: 'x', date: '2026-07-13', commit: 'abc' }), ['columns: # | Thi\\u202eng | When']],
    ]) {
      assert.equal(result.ok, false, label);
      assert.ok(!result.reason.includes('\u202e'), `${label}: ${JSON.stringify(result.reason)}`);
      for (const text of shown) assert.ok(result.reason.includes(text), `${label}: ${result.reason}`);
    }
  });

  test('refuses to reset an unrecognized Quick Tasks schema, leaving rows intact', () => {
    const garbled = [
      '# STATE',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Thing | When |',
      '|---|-------|------|',
      '| 1 | fix typo | 2026-01-01 |',
    ].join('\n');
    const before = garbled;

    const result = resetQuickTaskRows(garbled);
    assert.equal(result.ok, false);
    assert.match(result.reason, /unrecognized/);
    // The caller-owned content must never be mutated on a refused write.
    assert.equal(garbled, before);
    assert.ok(garbled.includes('| 1 | fix typo | 2026-01-01 |'), 'the original row must still be present — no write occurred');
  });

  // The reset and the prune take the same table, so they refuse it for the same reason: rows of an older milestone's
  // table are not to be cleared or moved while the newer one above it cannot be read (#7006 review).
  describe('a Quick Tasks table above the first readable one', () => {
    const QT_HEADER = '| # | Description | Date | Commit | Directory |';
    const QT_DELIM = '|---|-------------|------|--------|-----------|';
    const qtRow = (n) => `| ${n} | task ${n} | 2026-01-01 | c${n} | — |`;
    const OTHER = ['| Area | Note | Who | When | Why |', '|---|---|---|---|---|', '| a | b | c | d | e |'];
    const doc = (above, table, eol = '\n') => ['# STATE', '', ...above, '### Quick Tasks Completed (v1.0)', '', QT_HEADER, QT_DELIM, ...table, '', '## Notes', 'x', ''].join(eol);
    const live = (lines, heading = '### Quick Tasks Completed (v1.1+)') => [heading, '', ...lines, ''];
    const OLD = [qtRow(100), qtRow(101)];

    for (const [label, above, why] of [
      ['a ragged row', live([QT_HEADER, QT_DELIM, qtRow(1), '| 2 | ragged |']), 'cells, expected 5'],
      ['a row with an unescaped pipe', live([QT_HEADER, QT_DELIM, '| 1 | a | b | 2026-01-01 | c1 | — |']), 'cells, expected 5'],
      ['no delimiter row', live([QT_HEADER, qtRow(1)]), 'delimiter'],
      ['a delimiter of another width', live([QT_HEADER, '|---|---|', qtRow(1)]), 'mismatch'],
      ['another table before it', live([...OTHER, '', QT_HEADER, QT_DELIM, qtRow(1)]), 'another table stands before it'],
      ['a parent heading that also holds the readable one', live([QT_HEADER, QT_DELIM, '| 1 | ragged |'], '## Quick Tasks Completed'), 'cells, expected 5'],
      // Nothing but the header is left of the table. It is still the newest table's, so it is not passed over.
      ['its header line only', live([QT_HEADER]), 'delimiter'],
      // A row whose cells are the Quick Tasks columns can be a table that lost the blank line above it.
      ['its header as a row of another table', live([...OTHER, QT_HEADER]), 'another table stands before it'],
    ]) {
      test(`with ${label}: the reset and the prune refuse for the same reason`, () => {
        for (const eol of ['\n', '\r\n']) {
          const state = doc(above, OLD, eol);
          const reset = resetQuickTaskRows(state);
          assert.equal(reset.ok, false, 'the older rows must not be cleared');
          assert.ok(reset.reason.includes(why), reset.reason);
          assert.ok(reset.reason.includes(`"${above[0].replace(/^#+ /, '')}"`), reset.reason);
          assert.ok(reset.reason.includes('"Quick Tasks Completed (v1.0)"'), reset.reason);
          assert.deepEqual(pruneQuickTaskRows(state, 0), reset);
        }
      });
    }

    for (const [label, above] of [
      ['none', []],
      ['a table of an unknown schema', live(OTHER)],
      ['prose only', live(['none yet'])],
      ['a ragged example in fenced code', live(['```', QT_HEADER, QT_DELIM, '| 1 | ragged |', '```'])],
      ['a parent heading that only holds the readable section', live(OTHER, '## Quick Tasks Completed')],
    ]) {
      test(`${label}: the reset clears the readable table (control)`, () => {
        const reset = resetQuickTaskRows(doc(above, OLD));
        assert.equal(reset.ok, true, reset.reason);
        assert.equal(reset.value.cleared, 2);
        assert.equal(reset.value.content, doc(above, []));
      });
    }

    test('a ragged table below the readable one does not refuse the reset (control)', () => {
      const below = ['### Quick Tasks Completed (v0.9)', '', QT_HEADER, QT_DELIM, '| 1 | ragged |', ''].join('\n');
      const reset = resetQuickTaskRows(doc([], OLD) + below);
      assert.equal(reset.ok, true, reset.reason);
      assert.equal(reset.value.content, doc([], []) + below);
    });
  });

  test('empty input and non-string input both return a typed failure, never throw', () => {
    let r1;
    let r2;
    assert.doesNotThrow(() => { r1 = resetQuickTaskRows(''); });
    assert.equal(r1.ok, false);
    assert.doesNotThrow(() => { r2 = resetQuickTaskRows(42); });
    assert.equal(r2.ok, false);
  });

  test('fails loud with a reason when the Quick Tasks Completed section is absent', () => {
    const noSection = '# STATE\n\n### Blockers/Concerns\nNone\n';
    const result = resetQuickTaskRows(noSection);
    assert.equal(result.ok, false);
    assert.equal(result.reason, QUICK_TASKS_SECTION_ABSENT);
  });

  test('CRLF input keeps \\r\\n in the touched section (no mixed EOL)', () => {
    const crlfState = noStatusState.replace(/\n/g, '\r\n');
    const result = resetQuickTaskRows(crlfState);
    assert.equal(result.ok, true);

    const section = result.value.content.split('### Blockers/Concerns')[0];
    assert.ok(!/(?<!\r)\n/.test(section), 'expected no bare \\n (mixed EOL) in the touched section');
    assert.ok(section.includes('\r\n'), 'expected \\r\\n to be preserved');
  });

  test('an unrelated preceding table (different schema) is untouched; only the quick table is cleared', () => {
    const doc = [
      '# STATE',
      '',
      '## Roadmap Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- | --- |',
      '| 1. Alpha | 2/2 | Complete | ✅ |',
      '',
      '### Quick Tasks Completed',
      '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 1 | fix typo | 2026-01-01 | abc1234 | — |',
      '',
      '### Blockers/Concerns',
      'None',
    ].join('\n');

    const result = resetQuickTaskRows(doc);
    assert.equal(result.ok, true);
    assert.equal(result.value.cleared, 1);
    assert.ok(
      result.value.content.includes('| 1. Alpha | 2/2 | Complete | ✅ |'),
      'the unrelated RoadmapProgress row must survive untouched',
    );
    assert.ok(!result.value.content.includes('fix typo'));
  });

  // Review of #6561 (Major 1): the header is the line parseMarkdownTable takes as one, never a one-pipe prose line.
  for (const before of [['| note'], ['|'], ['| note', '']]) {
    test(`a one-pipe line before the table (${JSON.stringify(before)}) stays, and only the data rows are cleared`, () => {
      const head = ['# STATE', '', '### Quick Tasks Completed', '', ...before,
        '| # | Description | Date | Commit | Directory |', '|---|-------------|------|--------|-----------|'];
      const tail = ['', '### Blockers/Concerns', 'None'];
      const state = [...head, '| 1 | a | 2026-01-01 | c1 | — |', '| 2 | b | 2026-01-02 | c2 | — |', ...tail].join('\n');
      assert.deepEqual(resetQuickTaskRows(state), {
        ok: true, value: { content: [...head, ...tail].join('\n'), cleared: 2, variant: 'no-status' },
      });
    });
  }

  test('property: reset always clears exactly the input row count and never touches the header line', () => {
    const rowCountArb = fc.integer({ min: 0, max: 50 });
    fc.assert(
      fc.property(rowCountArb, (n) => {
        const rows = [];
        for (let i = 1; i <= n; i++) {
          rows.push(`| ${i} | task ${i} | 2026-01-01 | abc${String(i).padStart(4, '0')} | — |`);
        }
        const state = [
          '# STATE',
          '',
          '### Quick Tasks Completed',
          '',
          '| # | Description | Date | Commit | Directory |',
          '|---|-------------|------|--------|-----------|',
          ...rows,
          '',
          '### Blockers/Concerns',
          'None',
        ].join('\n');
        const headerLine = state.split('\n')[4];

        const result = resetQuickTaskRows(state);
        assert.equal(result.ok, true, `expected ok:true, got ${JSON.stringify(result)}`);
        assert.equal(result.value.cleared, n);
        assert.ok(result.value.content.includes(headerLine), 'header line must be unchanged');
      }),
      { seed: 20260817, numRuns: 50 },
    );
  });
});

describe('migrateQuickTasksTable (#3730 option b)', () => {
  const legacyState = (eol = '\n') => [
    '# State',
    '',
    '## Quick Tasks Completed',
    '',
    '| Date | Slug | Scope | Artifacts |',
    '|------|------|-------|-----------|',
    '| 2026-04-17 | 260417-abc | bootstrap | roles/x |',
    '| 2026-05-02 | 260502-def | cli | quick/y |',
  ].join(eol) + eol;

  test('migrates the legacy pre-registry schema', () => {
    const r = migrateQuickTasksTable(legacyState());
    assert.equal(r.ok, true, `migrate failed: ${r.reason}`);
    assert.equal(r.value.migrated, true);
    assert.ok(r.value.content.includes('| # | Description | Date | Commit | Status | Directory |'),
      'canonical with-status header is written');
    assert.ok(r.value.content.includes('| 1 | 260417-abc · bootstrap | 2026-04-17 | — | — | roles/x |'),
      'Slug+Scope bucket into Description; Artifacts maps to Directory; # renumbered');
    assert.ok(r.value.content.includes('| 2 | 260502-def · cli | 2026-05-02 | — | — | quick/y |'),
      'every data row migrates');
    assert.ok(!r.value.content.includes('| Date | Slug |'), 'the legacy header is gone');
  });

  test('keeps unknown-named columns losslessly in the Description bucket', () => {
    const state = [
      '# State', '', '## Quick Tasks Completed', '',
      '| Date | Owner |', '|------|-------|', '| 2026-04-17 | sim |',
    ].join('\n');
    const r = migrateQuickTasksTable(state);
    assert.equal(r.ok, true);
    assert.ok(r.value.content.includes('Owner: sim'), 'unknown column keeps its name: value');
  });

  test('no-ops a canonical table (byte-identical)', () => {
    const canonical = [
      '# State', '', '## Quick Tasks Completed', '',
      '| # | Description | Date | Commit | Directory |',
      '|---|-------------|------|--------|-----------|',
      '| 1 | existing | 2026-04-17 | deadbee | ./quick/a/ |',
    ].join('\n');
    const r = migrateQuickTasksTable(canonical);
    assert.equal(r.ok, true);
    assert.equal(r.value.migrated, false);
    assert.equal(r.value.content, canonical);
  });

  test('no-ops an absent section (absence is normal, #2142)', () => {
    const r = migrateQuickTasksTable('# State\n\n## Other\n');
    assert.equal(r.ok, true);
    assert.equal(r.value.migrated, false);
  });

  test('fails loud on an unparseable table', () => {
    const state = '# State\n\n## Quick Tasks Completed\n\nnot a table\n';
    const r = migrateQuickTasksTable(state);
    assert.equal(r.ok, false);
    assert.ok(r.reason.length > 0, 'carries the parse failure reason');
  });

  test('preserves CRLF section endings', () => {
    const r = migrateQuickTasksTable(legacyState('\r\n'));
    assert.equal(r.ok, true);
    assert.ok(r.value.content.includes('\r\n'), 'CRLF preserved');
    assert.ok(!/[^\r]\n/.test(r.value.content.split('## Quick Tasks Completed')[1] || ''),
      'no mixed EOL introduced into the section');
  });

  // Review of #6561 (Major 1): the legacy table is the one parseMarkdownTable read, never a one-pipe prose line.
  for (const before of [['| note'], ['|'], ['| note', '']]) {
    test(`a one-pipe line before the table (${JSON.stringify(before)}) stays, and the legacy table is the one replaced`, () => {
      const head = ['# State', '', '## Quick Tasks Completed', '', ...before];
      const state = [...head, '| Date | Slug |', '|------|------|', '| 2026-04-17 | 260417-abc |', '', 'after'].join('\n');
      const canonical = TABLE_SCHEMAS.QuickTasks.find((v) => v.label === 'with-status').columns;
      assert.deepEqual(migrateQuickTasksTable(state), {
        ok: true,
        value: {
          content: [...head,
            `| ${canonical.join(' | ')} |`,
            `| ${canonical.map((c) => '-'.repeat(Math.max(3, c.length + 2))).join(' | ')} |`,
            '| 1 | 260417-abc | 2026-04-17 | — | — | — |', '', 'after'].join('\n'),
          migrated: true,
          from: ['Date', 'Slug'],
          rows: 1,
        },
      });
    });
  }

  // #6389: an append and a prune read the rows below a gap as rows of the table, so the migration converts them too.
  for (const eol of ['\n', '\r\n']) {
    test(`rows below a gap migrate with the table, and what is not a row stays as it is (${eol === '\n' ? 'LF' : 'CRLF'})`, () => {
      const notRows = ['| see the archive', '', '```', '| 2026-01-01 | example |', '```', '', '| Note | Value | More |', '|---|---|---|', '| keep | me | too |'];
      const doc = (header, delimiter, first, second) => ['# State', '', '## Quick Tasks Completed', '',
        header, delimiter, first, '', 'prose', second, ...notRows, ''].join(eol);
      const canonical = TABLE_SCHEMAS.QuickTasks.find((v) => v.label === 'with-status').columns;
      const migrated = migrateQuickTasksTable(doc('| Date | Slug |', '|------|------|', '| 2026-04-17 | 260417-abc |', '| 2026-04-18 | 260418-def |'));
      assert.deepEqual(migrated, {
        ok: true,
        value: {
          content: doc(`| ${canonical.join(' | ')} |`, `| ${canonical.map((c) => '-'.repeat(Math.max(3, c.length + 2))).join(' | ')} |`,
            '| 1 | 260417-abc | 2026-04-17 | — | — | — |', '| 2 | 260418-def | 2026-04-18 | — | — | — |'),
          migrated: true,
          from: ['Date', 'Slug'],
          rows: 2,
        },
      });
      const appended = appendQuickTaskRow(migrated.value.content, { description: 'new', date: 'd', commit: 'c' });
      assert.equal(appended.ok, true, appended.reason);
      assert.equal(appended.value.row, '| 3 | new | d | c | — | — |');
    });
  }

  test('a migrated table is appendable (round-trip)', () => {
    const migrated = migrateQuickTasksTable(legacyState());
    const appended = appendQuickTaskRow(migrated.value.content, {
      description: 'probe', date: '2026-08-20', commit: 'deadbee', directory: './quick/probe/',
    });
    assert.equal(appended.ok, true, `append after migrate failed: ${appended.reason}`);
    assert.ok(appended.value.row.includes('probe'));
  });
});

describe('quick-tasks-migrate CLI and workflow wiring (#3730)', () => {
  const { createTempProject, cleanup, runGsdTools, homeSandboxEnv } = require('./helpers.cjs');
  const { seedWorkstream } = require('./fixtures/index.cjs');
  const fs = require('node:fs');
  const path = require('node:path');

  test('quick-tasks-migrate CLI round-trip', (t) => {
    const tmpDir = createTempProject('gsd-3730-cli-');
    t.after(() => cleanup(tmpDir));
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, [
      '# State', '', '## Quick Tasks Completed', '',
      '| Date | Slug | Scope | Artifacts |',
      '|------|------|-------|-----------|',
      '| 2026-04-17 | 260417-abc | bootstrap | roles/x |',
    ].join('\n'));

    const first = runGsdTools('quick-tasks-migrate', tmpDir);
    assert.equal(first.success, true, `migrate failed: ${first.error}`);
    const firstOut = JSON.parse(first.output);
    assert.equal(firstOut.migrated, true);
    assert.deepEqual(firstOut.from, ['Date', 'Slug', 'Scope', 'Artifacts']);
    assert.ok(fs.readFileSync(statePath, 'utf8').includes('| # | Description | Date | Commit | Status | Directory |'),
      'STATE.md rewritten to canonical');

    const second = runGsdTools('quick-tasks-migrate', tmpDir);
    assert.equal(second.success, true, `second migrate failed: ${second.error}`);
    assert.equal(JSON.parse(second.output).migrated, false, 'a canonical table is a no-op');
  });

  test('quick task migration and append target the selected workstream (#5051)', (t) => {
    const tmpDir = createTempProject('gsd-5051-cli-');
    t.after(() => cleanup(tmpDir));
    const legacyState = [
      '# State', '', '## Quick Tasks Completed', '',
      '| Date | Slug | Scope | Artifacts |',
      '|------|------|-------|-----------|',
      '| 2026-04-17 | 260417-abc | bootstrap | roles/x |',
    ].join('\n');
    const workstreamDir = seedWorkstream(tmpDir, { name: 'alpha', state: legacyState });
    const envWorkstreamDir = seedWorkstream(tmpDir, { name: 'beta', state: legacyState });
    const statePath = path.join(workstreamDir, 'STATE.md');
    const env = homeSandboxEnv(tmpDir);

    const migrated = runGsdTools(['quick-tasks-migrate', '--ws', 'alpha'], tmpDir, env);
    assert.equal(migrated.success, true, `migrate failed: ${migrated.error}`);
    assert.equal(JSON.parse(migrated.output).migrated, true);
    assert.match(fs.readFileSync(statePath, 'utf8'), /\| # \| Description \| Date \| Commit \| Status \| Directory \|/);

    const appended = runGsdTools(
      ['quick-tasks-append', '--ws', 'alpha', '--task', 'Fix thing'], tmpDir, env,
    );
    assert.equal(appended.success, true, `append failed: ${appended.error}`);
    assert.match(fs.readFileSync(statePath, 'utf8'), /\| Fix thing \|/);

    const viaEnv = runGsdTools(
      ['quick-tasks-append', '--task', 'Via env'], tmpDir,
      { ...env, GSD_WORKSTREAM: 'alpha' },
    );
    assert.equal(viaEnv.success, true, `env append failed: ${viaEnv.error}`);
    assert.match(fs.readFileSync(statePath, 'utf8'), /\| Via env \|/);

    const migratedViaEnv = runGsdTools('quick-tasks-migrate', tmpDir,
      { ...env, GSD_WORKSTREAM: 'beta' });
    assert.equal(migratedViaEnv.success, true, `env migrate failed: ${migratedViaEnv.error}`);
    assert.equal(JSON.parse(migratedViaEnv.output).migrated, true);
    assert.match(fs.readFileSync(path.join(envWorkstreamDir, 'STATE.md'), 'utf8'),
      /\| # \| Description \| Date \| Commit \| Status \| Directory \|/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'STATE.md')), false);
  });

  test('an active workstream leaves an existing root STATE.md untouched (#5051)', (t) => {
    const tmpDir = createTempProject('gsd-5051-root-');
    t.after(() => cleanup(tmpDir));
    const legacyState = [
      '# State', '', '## Quick Tasks Completed', '',
      '| Date | Slug | Scope | Artifacts |',
      '|------|------|-------|-----------|',
      '| 2026-04-17 | 260417-abc | bootstrap | roles/x |',
    ].join('\n');
    const rootPath = path.join(tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(rootPath, legacyState);
    const workstreamDir = seedWorkstream(tmpDir, { name: 'alpha', state: legacyState, active: true });
    const env = homeSandboxEnv(tmpDir);

    const migrated = runGsdTools('quick-tasks-migrate', tmpDir, env);
    assert.equal(migrated.success, true, `migrate failed: ${migrated.error}`);
    assert.equal(JSON.parse(migrated.output).migrated, true);
    assert.equal(fs.readFileSync(rootPath, 'utf8'), legacyState);

    const appended = runGsdTools(['quick-tasks-append', '--task', 'Pointer task'], tmpDir, env);
    assert.equal(appended.success, true, `append failed: ${appended.error}`);
    assert.match(fs.readFileSync(path.join(workstreamDir, 'STATE.md'), 'utf8'), /\| Pointer task \|/);
    assert.equal(fs.readFileSync(rootPath, 'utf8'), legacyState);
  });

  test('quick task migration and append target a selected project (#5051)', (t) => {
    const tmpDir = createTempProject('gsd-5051-project-');
    t.after(() => cleanup(tmpDir));
    const projectDir = path.join(tmpDir, '.planning', 'client');
    fs.mkdirSync(projectDir);
    const statePath = path.join(projectDir, 'STATE.md');
    fs.writeFileSync(statePath, [
      '# State', '', '## Quick Tasks Completed', '',
      '| Date | Slug | Scope | Artifacts |',
      '|------|------|-------|-----------|',
      '| 2026-04-17 | 260417-abc | bootstrap | roles/x |',
    ].join('\n'));
    const env = { ...homeSandboxEnv(tmpDir), GSD_PROJECT: 'client' };

    const migrated = runGsdTools('quick-tasks-migrate', tmpDir, env);
    assert.equal(migrated.success, true, 'project migrate failed: ' + migrated.error);
    assert.equal(JSON.parse(migrated.output).migrated, true);

    const appended = runGsdTools(['quick-tasks-append', '--task', 'Project task'], tmpDir, env);
    assert.equal(appended.success, true, 'project append failed: ' + appended.error);
    assert.match(fs.readFileSync(statePath, 'utf8'), /\| Project task \|/);
    assert.equal(fs.existsSync(path.join(tmpDir, '.planning', 'STATE.md')), false);
  });

  test('migration reports a missing scoped STATE.md as an error (#5051)', (t) => {
    const tmpDir = createTempProject('gsd-5051-missing-');
    t.after(() => cleanup(tmpDir));
    seedWorkstream(tmpDir, { name: 'alpha' });
    const env = homeSandboxEnv(tmpDir);

    const scoped = runGsdTools(['quick-tasks-migrate', '--ws', 'alpha'], tmpDir, env);
    assert.equal(scoped.success, false);
    assert.match(scoped.error, /quick-tasks-migrate: STATE\.md not found/);

    const append = runGsdTools(['quick-tasks-append', '--ws', 'alpha', '--task', 'Missing task'], tmpDir, env);
    assert.equal(append.success, false);
    assert.match(append.error, /quick-tasks-append: STATE\.md not found/);
    assert.match(append.error, /workstreams[\\/]alpha[\\/]STATE\.md/);

    fs.mkdirSync(path.join(tmpDir, '.planning', 'client'));
    const projectScoped = runGsdTools('quick-tasks-migrate', tmpDir,
      { ...env, GSD_PROJECT: 'client' });
    assert.equal(projectScoped.success, false);
    assert.match(projectScoped.error, /quick-tasks-migrate: STATE\.md not found/);

    const root = runGsdTools('quick-tasks-migrate', tmpDir, env);
    assert.equal(root.success, true);
    assert.equal(JSON.parse(root.output).migrated, false);
  });

  test('quick and fast run the migration check first', () => {
    const fast = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'fast.md'), 'utf8');
    const quick = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md'), 'utf8');
    // Compare the INVOCATIONS, not first prose mentions — fast.md's prose
    // names the append helper (~line 77) before the bash block that runs both.
    const fastMigrate = fast.indexOf('gsd_run quick-tasks-migrate');
    const fastAppend = fast.indexOf('gsd_run quick-tasks-append');
    assert.ok(fastMigrate !== -1, 'fast.md invokes quick-tasks-migrate');
    assert.ok(fastAppend !== -1 && fastMigrate < fastAppend, 'the migration runs BEFORE the append');
    assert.ok(quick.includes('quick-tasks-migrate'),
      'quick.md documents and invokes the migration path (#3730)');
  });
});

// ─── pruneQuickTaskRows (#6389) ──────────────────────────────────────────────

describe('pruneQuickTaskRows (#6389)', () => {
  const { pruneQuickTaskRows } = require('../gsd-core/bin/lib/markdown-table.cjs');

  const HEADER_5 = '| # | Description | Date | Commit | Directory |';
  const DELIM_5 = '|---|-------------|------|--------|-----------|';
  const HEADER_6 = '| # | Description | Date | Commit | Status | Directory |';
  const DELIM_6 = '|---|-------------|------|--------|--------|-----------|';

  /** `n` rows in append order: directory-less ordinal rows (the `/gsd-fast` shape). */
  function rows5(n, from = 1) {
    return Array.from({ length: n }, (_, i) => `| ${from + i} | task ${from + i} | 2026-10-01 | c${from + i} | — |`);
  }

  function stateWith(header, delim, rows, eol = '\n', before = []) {
    return [
      '# STATE', '', 'Intro prose.', '',
      '### Quick Tasks Completed', '', 'Prose before the table.', '', ...before,
      header, delim, ...rows, '',
      'Prose after the table.', '',
      '### Blockers/Concerns', 'None', '',
    ].join(eol);
  }

  test('keeps the last N rows in table order and returns the older ones verbatim with the header and delimiter', () => {
    const rows = rows5(5);
    const state = stateWith(HEADER_5, DELIM_5, rows);
    const result = pruneQuickTaskRows(state, 2);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, {
      content: stateWith(HEADER_5, DELIM_5, rows.slice(3)),
      archived: rows.slice(0, 3),
      header: HEADER_5,
      delimiter: DELIM_5,
      variant: 'no-status',
      kept: 2,
    });
  });

  test('with-status variant: rows and header move verbatim, the kept table still parses as with-status', () => {
    const rows = [
      '| 260101-abc | quick one | 2026-01-01 | a1 | Pass | [dir](./quick/260101-abc-one/) |',
      '| 2 | fast two   | 2026-01-02 | a2 | — | — |',
      '|  260103-xyz  |  spaced  | 2026-01-03 | a3 | Pass | — |',
    ];
    const state = stateWith(HEADER_6, DELIM_6, rows);
    const result = pruneQuickTaskRows(state, 1);
    assert.equal(result.ok, true);
    assert.equal(result.value.variant, 'with-status');
    assert.deepEqual(result.value.archived, rows.slice(0, 2), 'cell spacing and links are kept byte for byte');
    const table = findTableBySchema(result.value.content, 'QuickTasks');
    assert.deepEqual(table.columns, TABLE_SCHEMAS.QuickTasks.find((v) => v.label === 'with-status').columns);
    assert.deepEqual(table.rows.map((r) => r['#']), ['260103-xyz']);
  });

  test('N = 0 moves every row and leaves the header and delimiter', () => {
    const rows = rows5(3);
    const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, rows), 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, rows);
    assert.equal(result.value.kept, 0);
    assert.equal(result.value.content, stateWith(HEADER_5, DELIM_5, []));
  });

  for (const n of [3, 4, 1000]) {
    test(`N = ${n} with 3 rows moves nothing and returns the same content`, () => {
      const state = stateWith(HEADER_5, DELIM_5, rows5(3));
      const result = pruneQuickTaskRows(state, n);
      assert.equal(result.ok, true);
      assert.deepEqual(result.value.archived, []);
      assert.equal(result.value.kept, 3);
      assert.equal(result.value.content, state);
    });
  }

  test('an empty table moves nothing', () => {
    const state = stateWith(HEADER_5, DELIM_5, []);
    const result = pruneQuickTaskRows(state, 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, []);
    assert.equal(result.value.content, state);
  });

  test('CRLF: the rest of the file keeps its CRLF bytes and every returned line keeps its own CR', () => {
    const rows = rows5(4);
    const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, rows, '\r\n'), 1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, rows.slice(0, 3).map((r) => `${r}\r`));
    assert.equal(result.value.header, `${HEADER_5}\r`);
    assert.equal(result.value.delimiter, `${DELIM_5}\r`);
    assert.equal(result.value.content, stateWith(HEADER_5, DELIM_5, rows.slice(3), '\r\n'));
  });

  test('mixed EOLs: every byte outside the moved lines is kept, each moved line keeps its own ending', () => {
    const state = [
      '# STATE\r\n', '### Quick Tasks Completed\n', '\r\n',
      `${HEADER_5}\r\n`, `${DELIM_5}\n`, '| 1 | a | d | c | — |\r\n', '| 2 | b | d | c | — |\n', '| 3 | c | d | c | — |\r\n',
      '\n', 'tail\r\n',
    ].join('');
    const result = pruneQuickTaskRows(state, 1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, ['| 1 | a | d | c | — |\r', '| 2 | b | d | c | — |']);
    assert.equal(result.value.content, state.replace('| 1 | a | d | c | — |\r\n| 2 | b | d | c | — |\n', ''));
  });

  test('a table at the very end of the file whose last row has no EOL: the delimiter keeps its own terminator', () => {
    for (const eol of ['\n', '\r\n']) {
      const head = ['### Quick Tasks Completed', '', HEADER_5, DELIM_5];
      const state = [...head, '| 1 | a | d | c | — |', '| 2 | b | d | c | — |'].join(eol);
      const all = pruneQuickTaskRows(state, 0);
      assert.equal(all.ok, true);
      assert.equal(all.value.content, head.join(eol) + eol, 'only the row bytes are removed');
      assert.equal(all.value.archived[1], '| 2 | b | d | c | — |', 'the last row has no EOL to keep');
      const some = pruneQuickTaskRows(state, 1);
      assert.equal(some.value.content, [...head, '| 2 | b | d | c | — |'].join(eol));
    }
  });

  test('a terminated last row: its line break goes with it, at the end of the file and before prose', () => {
    for (const eol of ['\n', '\r\n']) {
      const head = ['### Quick Tasks Completed', '', HEADER_5, DELIM_5];
      const atEof = [...head, '| 1 | a | d | c | — |'].join(eol) + eol;
      assert.equal(pruneQuickTaskRows(atEof, 0).value.content, head.join(eol) + eol, 'no blank line is left behind');
      const beforeProse = [...head, '| 1 | a | d | c | — |', 'prose right after'].join(eol);
      assert.equal(pruneQuickTaskRows(beforeProse, 0).value.content, [...head, 'prose right after'].join(eol));
    }
  });

  // Review of #6561 (Major 1): a line that starts with `|` but has no second `|` is prose to parseMarkdownTable,
  // so it is prose to the prune too: the table below it is pruned and the line stays where it is.
  for (const before of [['| note'], ['|'], ['| note', ''], ['|', ''], ['  |  ', '| also prose', '']]) {
    test(`a one-pipe line before the table (${JSON.stringify(before)}) is not taken as its header`, () => {
      for (const eol of ['\n', '\r\n']) {
        const rows = rows5(4);
        const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, rows, eol, before), 1);
        assert.equal(result.ok, true);
        const cr = eol === '\r\n' ? '\r' : '';
        assert.deepEqual(result.value, {
          content: stateWith(HEADER_5, DELIM_5, rows.slice(3), eol, before),
          archived: rows.slice(0, 3).map((r) => r + cr),
          header: HEADER_5 + cr,
          delimiter: DELIM_5 + cr,
          variant: 'no-status',
          kept: 1,
        });
      }
    });
  }

  test('a second table later in the same section is not touched', () => {
    const tail = ['', '| Note | Value |', '|---|---|', '| keep | me |', ''];
    const state = ['### Quick Tasks Completed', '', HEADER_5, DELIM_5, ...rows5(3), ...tail].join('\n');
    const result = pruneQuickTaskRows(state, 1);
    assert.equal(result.ok, true);
    assert.equal(result.value.content, ['### Quick Tasks Completed', '', HEADER_5, DELIM_5, ...rows5(1, 3), ...tail].join('\n'));
  });

  // #7006: rows after a gap are rows the parse never counted, so "the last N" would be wrong: refused at any N.
  for (const [label, gap] of [['a blank line', ['']], ['two blank lines', ['', '']], ['prose', ['', 'prose', '']], ['a fenced example', ['', '```', 'x', '```', '']]]) {
    test(`a table split by ${label} is refused, never pruned in part`, () => {
      for (const eol of ['\n', '\r\n']) {
        const state = stateWith(HEADER_5, DELIM_5, [...rows5(2), ...gap, ...rows5(2, 3)], eol);
        for (const keep of [0, 1, 2, 3, 4, 5]) {
          const result = pruneQuickTaskRows(state, keep);
          assert.equal(result.ok, false, `N = ${keep}`);
          assert.notEqual(result.reason, QUICK_TASKS_SECTION_ABSENT);
        }
      }
    });
  }

  for (const [label, tail] of [
    ['a table of its own with as many columns', ['', HEADER_5, DELIM_5, ...rows5(2, 100)]],
    ['a one-pipe note', ['', '| see the archive']],
    ['a pipe line with another number of cells', ['', '| see | the archive |']],
    ['a row in a fenced example', ['', '```', ...rows5(1, 100), '```']],
    ['a row in an indented ~~~ example', ['', '  ~~~md', '', ...rows5(1, 100), '  ~~~']],
    ['a commented-out row', ['', '<!--', ...rows5(1, 100), '-->']],
    ['a table of its own that is split by a blank line', ['', HEADER_5, DELIM_5, ...rows5(2, 100), '', ...rows5(1, 102)]],
  ]) {
    test(`${label} after the table does not count as a split`, () => {
      const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, [...rows5(3), ...tail]), 1);
      assert.equal(result.ok, true, result.reason);
      assert.deepEqual(result.value.archived, rows5(2));
      assert.equal(result.value.content, stateWith(HEADER_5, DELIM_5, [...rows5(1, 3), ...tail]));
    });
  }

  test('suffixed sections: only the first recognized table is pruned, an older (v1.0) table is left alone', () => {
    const legacy = ['### Quick Tasks Completed (v1.0)', '', HEADER_5, DELIM_5, ...rows5(3, 100), ''];
    const state = ['# STATE', '', '### Quick Tasks Completed (v1.1+)', '', HEADER_5, DELIM_5, ...rows5(3), '', ...legacy].join('\n');
    const result = pruneQuickTaskRows(state, 1);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, rows5(2));
    assert.equal(result.value.content,
      ['# STATE', '', '### Quick Tasks Completed (v1.1+)', '', HEADER_5, DELIM_5, ...rows5(1, 3), '', ...legacy].join('\n'));
  });

  test('a legacy unrecognized table first in document order does not shadow a recognized one below it', () => {
    const state = [
      '### Quick Tasks Completed (v1.0)', '', '| # | Task | When |', '|---|---|---|', '| 1 | old | x |', '',
      '### Quick Tasks Completed (v1.1+)', '', HEADER_5, DELIM_5, ...rows5(2), '',
    ].join('\n');
    const result = pruneQuickTaskRows(state, 0);
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.archived, rows5(2));
  });

  test('no Quick Tasks section: QUICK_TASKS_SECTION_ABSENT', () => {
    assert.deepEqual(pruneQuickTaskRows('# STATE\n\n### Blockers/Concerns\nNone\n', 0), { ok: false, reason: QUICK_TASKS_SECTION_ABSENT });
  });

  test('a Quick Tasks heading inside a fenced code block is not a section', () => {
    const state = ['```', '### Quick Tasks Completed', '', HEADER_5, DELIM_5, ...rows5(2), '```', ''].join('\n');
    assert.deepEqual(pruneQuickTaskRows(state, 0), { ok: false, reason: QUICK_TASKS_SECTION_ABSENT });
  });

  for (const [label, body] of [
    ['an unknown schema', ['| # | Thing | When |', '|---|---|---|', '| 1 | a | b |']],
    ['a ragged row', [HEADER_5, DELIM_5, '| 1 | only | three |']],
    ['no table', ['just prose']],
    ['a missing delimiter', [HEADER_5, '| 1 | a | d | c | — |']],
    ['a one-pipe data row', [HEADER_5, DELIM_5, '| 1 | a | d | c | — |', '| note']],
  ]) {
    test(`${label}: fails loud, never the absent sentinel, returns no content`, () => {
      const result = pruneQuickTaskRows(['### Quick Tasks Completed', '', ...body, ''].join('\n'), 0);
      assert.equal(result.ok, false);
      assert.equal(typeof result.reason, 'string');
      assert.notEqual(result.reason, QUICK_TASKS_SECTION_ABSENT);
      assert.equal('value' in result, false);
    });
  }

  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null, undefined]) {
    test(`an invalid keep count (${String(bad)}) is refused`, () => {
      const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, rows5(3)), bad);
      assert.equal(result.ok, false);
      assert.equal('value' in result, false);
    });
  }

  test('non-string content is refused, never as the absent sentinel', () => {
    for (const bad of [undefined, null, 7]) {
      const result = pruneQuickTaskRows(bad, 0);
      assert.equal(result.ok, false);
      assert.notEqual(result.reason, QUICK_TASKS_SECTION_ABSENT);
    }
  });

  // #7006 review (Minor 1): a document that is empty or only whitespace has no Quick Tasks section.
  for (const empty of ['', '\n', '   \n', '  \r\n', '\r\n\r\n', '\t']) {
    test(`an empty or whitespace-only document (${JSON.stringify(empty)}): QUICK_TASKS_SECTION_ABSENT`, () => {
      assert.deepEqual(pruneQuickTaskRows(empty, 0), { ok: false, reason: QUICK_TASKS_SECTION_ABSENT });
    });
  }

  // The keep count is checked first: an empty document never turns an invalid count into "nothing to prune".
  for (const bad of [-1, 1.5, NaN]) {
    test(`an empty document with an invalid keep count (${String(bad)}) is refused, never as the absent sentinel`, () => {
      for (const empty of ['', '\n']) {
        const result = pruneQuickTaskRows(empty, bad);
        assert.equal(result.ok, false);
        assert.notEqual(result.reason, QUICK_TASKS_SECTION_ABSENT);
      }
    });
  }

  test('property: kept + moved rows are the original rows in order, and the rest of the file is unchanged', () => {
    const cell = fc.string({ unit: fc.constantFrom('a', 'Z', '0', ' ', '-', '[', ']', 'é', '\\|'), maxLength: 8 });
    const row = fc.tuple(cell, cell).map(([a, b]) => `| ${a.trim() || 'x'} | ${b} | d | c | — |`);
    // Prose lines before the table, one-pipe lines among them (review of #6561, Major 1).
    const proseLine = fc.constantFrom('', 'prose', '| note', '|', '  |  ', 'prose | x', '|-');
    fc.assert(fc.property(fc.array(row, { maxLength: 12 }), fc.nat(15), fc.constantFrom('\n', '\r\n'), fc.array(proseLine, { maxLength: 3 }),
      (rows, keep, eol, before) => {
        const result = pruneQuickTaskRows(stateWith(HEADER_5, DELIM_5, rows, eol, before), keep);
        assert.equal(result.ok, true);
        const moved = Math.max(0, rows.length - keep);
        const cr = eol === '\r\n' ? '\r' : '';
        assert.deepEqual(result.value.archived, rows.slice(0, moved).map((r) => r + cr));
        assert.equal(result.value.header, HEADER_5 + cr);
        assert.equal(result.value.content, stateWith(HEADER_5, DELIM_5, rows.slice(moved), eol, before));
      }), { seed: 6389 });
  });
});

// #6389: a table in an HTML comment or in fenced code is an example, not the Quick Tasks table, also when it stands
// above the real one. Every writer that locates the table takes the first header that is not hidden.
describe('an example table above the Quick Tasks table (#6389)', () => {
  const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
  const { pruneQuickTaskRows, quickTaskRows, QUICK_TASKS_SECTION_ABSENT } = require('../gsd-core/bin/lib/markdown-table.cjs');
  const fs = require('node:fs');
  const path = require('node:path');

  const HEADER = '| # | Description | Date | Commit | Directory |';
  const DELIM = '|---|-------------|------|--------|-----------|';
  const LEGACY = ['| Date | Slug | Scope | Artifacts |', '|------|------|-------|-----------|'];
  const old = (n) => `| ${n} | task ${n} | 2026-01-01 | c${n} | — |`;
  const example = [HEADER, DELIM, old(90), old(91)];
  const END = ['', '### Blockers/Concerns', 'None', ''];
  const doc = (above, table, eol = '\n', heading = '### Quick Tasks Completed') => ['# STATE', '', heading, '', ...above, ...table, ...END].join(eol);
  const HIDDEN = [
    ['commented out', ['<!--', ...example, '-->', '']],
    ['commented out, opening on its header line', [`<!-- ${HEADER}`, ...example.slice(1), '-->', '']],
    ['in a ``` fence', ['```md', ...example, '```', '']],
    ['in an indented ~~~ fence', ['  ~~~', ...example, '  ~~~', '']],
    ['commented out, in another shape', ['<!--', ...LEGACY, '| a | b | c | d |', '-->', '']],
    ['commented out, with a second one in a fence', ['<!--', ...example, '-->', '', '```', ...example, '```', '']],
    ['commented out, with no blank line before the table', ['<!--', ...example, '-->']],
  ];

  for (const [label, above] of HIDDEN) {
    for (const eol of ['\n', '\r\n']) {
      const name = `an example ${label} (${eol === '\n' ? 'LF' : 'CRLF'})`;
      test(`${name}: the append writes below the last real row and numbers from the real rows`, () => {
        const row = '| 8 | add import | 2026-07-13 | a574966 | — |';
        assert.deepEqual(
          appendQuickTaskRow(doc(above, [HEADER, DELIM, old(7)], eol), { description: 'add import', date: '2026-07-13', commit: 'a574966' }),
          { ok: true, value: { content: doc(above, [HEADER, DELIM, old(7), row], eol), row, variant: 'no-status', warnings: [] } },
        );
      });
      test(`${name}: the prune moves real rows and leaves the example`, () => {
        const pruned = pruneQuickTaskRows(doc(above, [HEADER, DELIM, old(1), old(2), old(3)], eol), 1);
        assert.equal(pruned.ok, true, pruned.reason);
        assert.equal(pruned.value.content, doc(above, [HEADER, DELIM, old(3)], eol));
        assert.deepEqual(pruned.value.archived.map((l) => l.trimEnd()), [old(1), old(2)]);
        assert.equal(pruned.value.kept, 1);
      });
      test(`${name}: the reset clears the real rows and leaves the example`, () => {
        assert.deepEqual(resetQuickTaskRows(doc(above, [HEADER, DELIM, old(1), old(2)], eol)),
          { ok: true, value: { content: doc(above, [HEADER, DELIM], eol), cleared: 2, variant: 'no-status' } });
      });
      test(`${name}: a real table in an old shape is migrated, the example is not`, () => {
        const migrated = migrateQuickTasksTable(doc(above, [...LEGACY, '| 2026-04-17 | 260417-abc | bootstrap | roles/x |'], eol));
        assert.equal(migrated.ok, true, migrated.reason);
        assert.equal(migrated.value.migrated, true);
        assert.equal(migrated.value.rows, 1);
        const [head] = migrated.value.content.split('| # | Description | Date | Commit | Status | Directory |');
        assert.equal(head, doc(above, [], eol).slice(0, head.length), 'everything above the real table is unchanged');
        assert.equal(head.length, ['# STATE', '', '### Quick Tasks Completed', '', ...above, ''].join(eol).length);
      });
    }

    test(`an example ${label} does not make its section the Quick Tasks section`, () => {
      const real = (rows) => ['### Quick Tasks Completed (v1.0)', '', HEADER, DELIM, ...rows, ''];
      const state = (rows) => doc(above, [], '\n', '### Quick Tasks Completed (v1.1+)') + real(rows).join('\n');
      const row = '| 8 | add import | d | c | — |';
      const appended = appendQuickTaskRow(state([old(7)]), { description: 'add import', date: 'd', commit: 'c' });
      assert.equal(appended.ok, true, appended.reason);
      assert.equal(appended.value.content, state([old(7), row]));
    });

    test(`with only an example ${label}, there is no table: every writer refuses`, () => {
      const state = doc(above, []);
      assert.equal(appendQuickTaskRow(state, { description: 'x', date: 'd', commit: 'c' }).ok, false);
      assert.equal(pruneQuickTaskRows(state, 0).ok, false);
      assert.equal(resetQuickTaskRows(state).ok, false);
      assert.equal(migrateQuickTasksTable(state).ok, false);
    });
  }

  test('a comment that ends right above the table hides nothing of it (control)', () => {
    const state = doc(['<!-- newest last -->'], [HEADER, DELIM, old(7)]);
    const appended = appendQuickTaskRow(state, { description: 'x', date: 'd', commit: 'c' });
    assert.equal(appended.ok, true, appended.reason);
    assert.equal(appended.value.content, doc(['<!-- newest last -->'], [HEADER, DELIM, old(7), '| 8 | x | d | c | — |']));
  });

  // What opens first wins: a fence line in a comment is comment text, and a comment marker in a fence is code.
  for (const [label, above] of [
    ['a comment that holds an opening ``` line', ['<!--', '```', ...example, '-->', '']],
    ['a comment that holds an opening ~~~ line and text after its end', ['<!-- draft', '~~~md', '--> end of draft', '']],
    ['a fence that holds an opening <!-- line', ['```', '<!--', ...example, '```', '']],
    ['a fence that holds a shorter fence line and a comment', ['````', '```', '<!--', ...example, '````', '']],
    ['a comment that closes and opens again on one line', ['<!-- a', '--> <!--', '```', ...example, '-->', '']],
  ]) {
    for (const eol of ['\n', '\r\n']) {
      test(`${label} (${eol === '\n' ? 'LF' : 'CRLF'}) does not hide the table below it`, () => {
        const row = '| 8 | x | d | c | — |';
        const appended = appendQuickTaskRow(doc(above, [HEADER, DELIM, old(7)], eol), { description: 'x', date: 'd', commit: 'c' });
        assert.equal(appended.ok, true, appended.reason);
        assert.equal(appended.value.content, doc(above, [HEADER, DELIM, old(7), row], eol));
      });
    }
  }

  // A stray opener hides nothing: a STATE.md that took quick tasks before keeps taking them (as `hiddenLineStarts` rules).
  const STRAY = [
    ['an unclosed <!-- line', ['<!-- newest last', '']],
    ['an unclosed ``` fence', ['```', '']],
    ['an unclosed ~~~ fence with an info string', ['~~~md', '']],
    ['an unclosed <!-- line below a closed example', ['<!--', ...example, '-->', '', '<!-- newest last', '']],
    ['an unclosed ``` fence below a closed example', ['```', ...example, '```', '', '````', '']],
  ];
  for (const [label, above] of STRAY) {
    for (const eol of ['\n', '\r\n']) {
      test(`${label} above the table (${eol === '\n' ? 'LF' : 'CRLF'}): the append, the prune, the reset and the migration still work on it`, () => {
        const row = '| 8 | x | d | c | — |';
        const appended = appendQuickTaskRow(doc(above, [HEADER, DELIM, old(7)], eol), { description: 'x', date: 'd', commit: 'c' });
        assert.equal(appended.ok, true, appended.reason);
        assert.equal(appended.value.content, doc(above, [HEADER, DELIM, old(7), row], eol));

        const pruned = pruneQuickTaskRows(doc(above, [HEADER, DELIM, old(1), old(2), old(3)], eol), 1);
        assert.equal(pruned.ok, true, pruned.reason);
        assert.equal(pruned.value.content, doc(above, [HEADER, DELIM, old(3)], eol));

        assert.deepEqual(resetQuickTaskRows(doc(above, [HEADER, DELIM, old(1), old(2)], eol)),
          { ok: true, value: { content: doc(above, [HEADER, DELIM], eol), cleared: 2, variant: 'no-status' } });

        const migrated = migrateQuickTasksTable(doc(above, [...LEGACY, '| 2026-04-17 | 260417-abc | bootstrap | roles/x |'], eol));
        assert.equal(migrated.ok, true, migrated.reason);
        assert.equal(migrated.value.rows, 1);
      });
    }
  }

  // #7006 review: a commented-out copy of the whole section, heading included, is no Quick Tasks section.
  const COPY = ['### Quick Tasks Completed', '', ...example];
  const REAL = '### Quick Tasks Completed';
  /** A document with the copy above the real section, directly below its heading, or below its table. */
  const withCopy = {
    'above the real section': (table) => ['# STATE', '', '<!--', ...COPY, '-->', '', REAL, '', ...table, ...END],
    'with a deeper heading in it, above the real section': (table) => ['# STATE', '', '<!--', ...COPY, '', '## Old', '-->', '', REAL, '', ...table, ...END],
    'between the real heading and its table': (table) => ['# STATE', '', REAL, '', '<!--', ...COPY, '-->', '', ...table, ...END],
    'below the real table': (table) => ['# STATE', '', REAL, '', ...table, '', '<!--', ...COPY, '-->', ...END],
  };
  for (const [where, lines] of Object.entries(withCopy)) {
    for (const eol of ['\n', '\r\n']) {
      test(`a commented-out section ${where} (${eol === '\n' ? 'LF' : 'CRLF'}): the writers and the reader use the real one`, () => {
        const state = (table) => lines(table).join(eol);
        const row = '| 8 | x | d | c | — |';
        const appended = appendQuickTaskRow(state([HEADER, DELIM, old(7)]), { description: 'x', date: 'd', commit: 'c' });
        assert.equal(appended.ok, true, appended.reason);
        assert.equal(appended.value.content, state([HEADER, DELIM, old(7), row]));

        const pruned = pruneQuickTaskRows(state([HEADER, DELIM, old(1), old(2), old(3)]), 1);
        assert.equal(pruned.ok, true, pruned.reason);
        assert.equal(pruned.value.content, state([HEADER, DELIM, old(3)]));
        assert.deepEqual(pruned.value.archived.map((l) => l.trimEnd()), [old(1), old(2)]);

        assert.deepEqual(resetQuickTaskRows(state([HEADER, DELIM, old(1), old(2)])),
          { ok: true, value: { content: state([HEADER, DELIM]), cleared: 2, variant: 'no-status' } });

        const migrated = migrateQuickTasksTable(state([...LEGACY, '| 2026-04-17 | 260417-abc | bootstrap | roles/x |']));
        assert.equal(migrated.ok, true, migrated.reason);
        assert.equal(migrated.value.rows, 1);

        assert.deepEqual(quickTaskRows(state([HEADER, DELIM, old(1), '', old(2)])).map((r) => r['#']), ['1', '2']);
      });
    }
  }

  test('with only a commented-out section there is no section: nothing is written into the comment', () => {
    const state = ['# STATE', '', '<!--', ...COPY, '-->', ''].join('\n');
    for (const result of [appendQuickTaskRow(state, { description: 'x', date: 'd', commit: 'c' }), pruneQuickTaskRows(state, 0), resetQuickTaskRows(state)]) {
      assert.deepEqual(result, { ok: false, reason: QUICK_TASKS_SECTION_ABSENT });
    }
    assert.deepEqual(quickTaskRows(state), []);
  });

  test('a stray <!-- above the heading hides no section (control)', () => {
    const state = (table) => ['# STATE', '', '<!-- notes', '', REAL, '', ...table, ...END].join('\n');
    const pruned = pruneQuickTaskRows(state([HEADER, DELIM, old(1), old(2)]), 1);
    assert.equal(pruned.ok, true, pruned.reason);
    assert.equal(pruned.value.content, state([HEADER, DELIM, old(2)]));
  });

  for (const [label, above] of HIDDEN.slice(0, 3)) {
    test(`CLI: quick-tasks-append and state prune work on the real table below an example ${label}`, (t) => {
      const tmpDir = createTempProject('gsd-6389-example-');
      t.after(() => cleanup(tmpDir));
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      /** The `#` of every row outside the example, whose rows are numbered 90 and up. */
      const numbers = (file) => splitLines(fs.readFileSync(file, 'utf8')).map((l) => /^\| (\d+) \|/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
      fs.writeFileSync(statePath, doc(above, [HEADER, DELIM, old(1), old(2), old(3)]));
      const shown = numbers(statePath).filter((n) => n >= 90);

      const appended = runGsdTools(['quick-tasks-append', '--task', 'NEWEST'], tmpDir);
      assert.ok(appended.success, appended.error);
      assert.deepEqual(numbers(statePath), [...shown, 1, 2, 3, 4], 'the new row is the last one of the real table');

      const pruned = runGsdTools(['state', 'prune', '--keep-recent-quick', '1'], tmpDir);
      assert.ok(pruned.success, pruned.error);
      assert.deepEqual(numbers(statePath), [...shown, 4]);
      assert.deepEqual(numbers(path.join(tmpDir, '.planning', 'STATE-ARCHIVE.md')), [1, 2, 3], 'no example row is archived');
    });
  }
});

describe('appendQuickTaskRow numbering after rows were pruned (#6389)', () => {
  const { pruneQuickTaskRows } = require('../gsd-core/bin/lib/markdown-table.cjs');

  const table = (rows) => ['### Quick Tasks Completed', '', '| # | Description | Date | Commit | Directory |',
    '|---|-------------|------|--------|-----------|', ...rows, ''].join('\n');
  const ordinal = (n) => `| ${n} | task ${n} | 2026-10-01 | c${n} | — |`;
  const other = (id) => `| ${id} | q | d | c | x |`;
  const firstCell = (row) => {
    const parsed = parseMarkdownTable(['| # | Description | Date | Commit | Directory |', '|---|---|---|---|---|', row].join('\n'));
    assert.equal(parsed.ok, true);
    return parsed.value.rows[0]['#'];
  };
  const append = (state, extra = {}) => appendQuickTaskRow(state, { description: 'n', date: 'd', commit: 'c', ...extra });

  test('rows 1-30, keep 20, append: the new row is 31, not 21 (which is already in the table)', () => {
    const pruned = pruneQuickTaskRows(table(Array.from({ length: 30 }, (_, i) => ordinal(i + 1))), 20);
    assert.equal(pruned.ok, true);
    const appended = append(pruned.value.content);
    assert.equal(appended.ok, true);
    assert.equal(firstCell(appended.value.row), '31');
  });

  test('a never-pruned table keeps today\'s rows.length + 1', () => {
    assert.equal(firstCell(append(table([ordinal(1), ordinal(2)])).value.row), '3');
  });

  test('quick-id rows count toward the row count but are not read as numbers', () => {
    assert.equal(firstCell(append(table([other('260101-abc'), other('260102-def'), ordinal(1)])).value.row), '4');
  });

  // #7006 review (Minor 2): no prune needed. A migrated legacy table keeps its date-numbered `#` column, so the next
  // directory-less row is one past the highest of those numbers (next gave rows.length + 1 = 3 here).
  test('a migrated legacy table with date-numbered # cells: the next directory-less row skips past them', () => {
    const legacy = ['# State', '', '## Quick Tasks Completed', '', '| # | Date | Slug |', '|---|------|------|',
      '| 260101 | 2026-01-01 | first |', '| 260102 | 2026-01-02 | second |', ''].join('\n');
    const migrated = migrateQuickTasksTable(legacy);
    assert.equal(migrated.ok, true, migrated.reason);
    assert.equal(migrated.value.migrated, true);
    assert.deepEqual(findTableBySchema(migrated.value.content, 'QuickTasks').rows.map((r) => r['#']), ['260101', '260102']);
    const appended = append(migrated.value.content);
    assert.equal(appended.ok, true, appended.reason);
    assert.deepEqual(findTableBySchema(appended.value.content, 'QuickTasks').rows.map((r) => r['#']), ['260101', '260102', '260103']);
  });

  test('the highest number wins over the row count when rows were removed', () => {
    assert.equal(firstCell(append(table([ordinal(7), ordinal(9)])).value.row), '10');
  });

  test('only cells made of ASCII digits are numbers', () => {
    const rows = ['12a', '-40', '4.5', '+9', ' ', '٣٣', '0x99', '1e9'].map(other);
    assert.equal(firstCell(append(table([...rows, ordinal(2)])).value.row), '10', 'max(9 rows, highest number 2) + 1');
  });

  test('numbers past Number.MAX_SAFE_INTEGER stay exact, and two successive appends never repeat one', () => {
    const first = append(table([ordinal('9007199254740992')]));
    assert.equal(firstCell(first.value.row), '9007199254740993');
    const second = append(first.value.content);
    assert.equal(firstCell(second.value.row), '9007199254740994');
    assert.equal(firstCell(append(table([ordinal('99999999999999999999')])).value.row), '100000000000000000000');
  });

  test('an explicit quick id is still used verbatim', () => {
    assert.equal(firstCell(append(table([ordinal(9)]), { quickId: '261122-zzz' }).value.row), '261122-zzz');
  });

  // #6389 review: over any mix of `#` cells (small and huge numbers, leading zeros, quick ids, non-ASCII digits and
  // other near-numbers), each appended number is all digits, greater than every all-digit `#` already in the table,
  // at least rows.length + 1, and a run of appends never repeats one.
  test('property: an appended number is new, above every numeric `#`, and at least rows.length + 1', () => {
    const cell = fc.oneof(
      fc.nat(60).map(String),
      fc.bigInt({ min: 9007199254740990n, max: 10n ** 22n }).map(String),
      fc.nat(60).map((n) => `00${n}`),
      fc.tuple(fc.integer({ min: 260101, max: 261231 }), fc.constantFrom('abc', 'zz9')).map(([d, s]) => `${d}-${s}`),
      fc.constantFrom('12a', '-40', '4.5', '+9', '٣٣', '0x99', '1e9', '—'),
    );
    fc.assert(fc.property(fc.array(cell, { maxLength: 15 }), fc.integer({ min: 1, max: 3 }), (cells, appends) => {
      let state = table(cells.map(other));
      const numeric = cells.filter((c) => /^[0-9]+$/.test(c)).map(BigInt);
      const seen = new Set(cells);
      for (let k = 0; k < appends; k++) {
        const appended = append(state);
        assert.equal(appended.ok, true);
        const n = firstCell(appended.value.row);
        assert.match(n, /^[0-9]+$/);
        for (const prior of numeric) assert.ok(BigInt(n) > prior, `${n} > ${prior}`);
        assert.ok(BigInt(n) >= BigInt(cells.length + k + 1), `${n} >= rows.length + 1 = ${cells.length + k + 1}`);
        assert.ok(!seen.has(n), `${n} is not already a # in the table`);
        seen.add(n);
        numeric.push(BigInt(n));
        state = appended.value.content;
      }
    }), { seed: 6389 });
  });
});

// ─── #6643: one fence grammar for table writers and heading readers ───────────

describe('#6643 fencedLineFlags follows the fence grammar tokenizeHeadings applies', () => {
  const flagsOf = (lines) => fencedLineFlags(lines.map((line) => ({ line, start: 0 })));
  const delimiter = fc.record({
    indent: fc.integer({ min: 0, max: 4 }),
    char: fc.constantFrom('`', '~'),
    len: fc.integer({ min: 3, max: 5 }),
    info: fc.constantFrom('', ' ', 'sh', ' md x', 'a`b', 'npm test``` runs the suite.', 'x~y'),
  }).map(({ indent, char, len, info }) => ' '.repeat(indent) + char.repeat(len) + info);

  test('both treat the same generated lines as inside a fence', () => {
    fc.assert(fc.property(fc.array(fc.oneof(delimiter, fc.constantFrom('', 'text')), { maxLength: 12 }), (generated) => {
      // A probe heading after every line: the heading reader lists it exactly when it is outside a fence.
      const lines = generated.flatMap((line) => [line, '# probe']);
      const headingLines = new Set(tokenizeHeadings(lines.join('\n')).map((h) => h.line - 1));
      const flags = flagsOf(lines);
      for (let i = 1; i < lines.length; i += 2) assert.equal(flags[i], !headingLines.has(i), JSON.stringify({ lines, at: i }));
    }), { numRuns: 300 });
  });

  test('a line of inline code opens no fence', () => {
    assert.deepEqual(flagsOf(['```npm test``` runs the suite.', 'text']), [false, false]);
  });

  test('an unclosed fence runs to the end', () => {
    const lines = ['```sh', 'npm test', '```', '~~~', 'text'].map((line) => ({ line, start: 0 }));
    assert.deepEqual(fencedLineFlags(lines), [true, true, true, true, true]);
  });
});

// ─── #6643: comments and code blocks are read in one pass ─────────────────────

describe('#6643 hiddenLineStarts reads comments and code blocks in one pass', () => {
  // One line of each kind, none of which can be read as another.
  const kinds = ['<!--', '-->', '<!-- c -->', '```', '```sh', '~~~', 'text'];

  // The reference: a state machine over the line kinds. A bare fence line closes; `sh` can only open.
  const hiddenByKind = (lines) => {
    const hidden = lines.map(() => false);
    let inComment = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inComment) {
        hidden[i] = true;
        inComment = line !== '-->' && line !== '<!-- c -->';
      } else if (line === '<!--' || line === '<!-- c -->') {
        hidden[i] = true;
        // A comment that is never closed covers its own line only.
        inComment = line === '<!--' && lines.slice(i + 1).some((l) => l === '-->' || l === '<!-- c -->');
      } else if (line === '```' || line === '```sh' || line === '~~~') {
        const close = lines.indexOf(line === '~~~' ? '~~~' : '```', i + 1);
        if (close === -1) break;
        hidden.fill(true, i, close + 1);
        i = close;
      }
    }
    return hidden;
  };

  test('the same generated lines are hidden as the reference hides', () => {
    fc.assert(fc.property(fc.array(fc.constantFrom(...kinds), { maxLength: 14 }), fc.constantFrom('\n', '\r\n'), (lines, eol) => {
      const starts = hiddenLineStarts(lines.join(eol));
      let start = 0;
      const actual = lines.map((line) => {
        const hidden = starts.has(start);
        start += line.length + eol.length;
        return hidden;
      });
      assert.deepEqual(actual, hiddenByKind(lines), JSON.stringify({ lines, eol }));
    }), { numRuns: 500 });
  });
});

describe('#7420 escapeCell keeps a value on its row', () => {
  const { escapeCell, splitTableRow } = require('../gsd-core/bin/lib/markdown-table.cjs');

  test('a lone CR, U+2028, U+2029 and control characters become spaces', () => {
    assert.equal(escapeCell('open\r## Heading'), 'open ## Heading');
    assert.equal(escapeCell('a\u2028b\u2029c'), 'a b c');
    assert.equal(escapeCell('a\u0000b\u001bc\u007fd\u0085e\u009ff\u000bg'), 'a b c d e f g');
    assert.equal(escapeCell('a\r\nb\nc'), 'a b c');
    assert.equal(escapeCell('\ra\r'), 'a');
  });

  test('a value without those characters is escaped as before', () => {
    assert.equal(escapeCell(' a | b \\ c \u00a0é '), 'a \\| b \\\\ c \u00a0é');
  });

  test('any value stays one line and reads back as one cell', () => {
    const piece = fc.constantFrom('a', '|', '\\', ' ', '\r', '\n', '\t', '\u001b', '\u0085', '\u2028', '\u2029');
    fc.assert(fc.property(fc.array(piece, { maxLength: 12 }), (parts) => {
      const cell = escapeCell(parts.join(''));
      // eslint-disable-next-line no-control-regex -- #7420: the control characters are the subject
      assert.doesNotMatch(cell, /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/);
      assert.equal(splitTableRow(`| ${cell} | x |`).length, 2);
    }));
  });

  test('a cell with a TAB in it is written back unchanged', () => {
    // src/phase.cts looks a raw cell up with `escapeCell(current)`.
    assert.equal(escapeCell('a\tb'), 'a\tb');
    const state = [
      '### Quick Tasks Completed', '',
      '| # | Description | Date | Commit |',
      '|---|-------------|------|--------|',
      '| 1 | a\tb | 2026-01-01 | abc |', '',
    ].join('\n');
    const result = migrateQuickTasksTable(state);
    assert.equal(result.ok && result.value.migrated, true, JSON.stringify(result));
    assert.ok(result.value.content.includes('| 1 | a\tb | 2026-01-01 | abc |'), result.value.content);
  });
});
