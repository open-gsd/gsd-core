/**
 * #5761 (Phase 1 of epic #5692): the Roadmap Progress Module is the one owner of
 * "which table is the Progress table, and what is its milestone slice". These
 * tests pin the owner's rule and assert every migrated reader (the Progress
 * counters, the state contract, the workstream inventory) agrees with it. A
 * deliberately divergent reader is run through the same agreement check to
 * prove the check can go red.
 */
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const {
  locateRoadmapProgress,
  findProgressSection,
  normalizeMilestoneToken,
  parseProgressPhaseCell,
  progressPhaseCellRe,
  progressRowPhaseId,
} = require('../gsd-core/bin/lib/roadmap-progress.cjs');
const { findTableWithColumns } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { deriveProgressFromRoadmap } = require('../gsd-core/bin/lib/phase-lifecycle.cjs');
const { buildStateContract } = require('../gsd-core/bin/lib/state-contract.cjs');
const { inspectWorkstream, parseRoadmapProgressRows } = require('../gsd-core/bin/lib/workstream-inventory.cjs');
const { phaseKeyFromToken, phaseDirectoryContext } = require('../gsd-core/bin/lib/phase-id.cjs');
const { escapeRegex: idRe } = require('../gsd-core/bin/lib/pattern.cjs');
const { cleanup, runGsdTools } = require('./helpers.cjs');
const { createFixture, seedWorkstream } = require('./fixtures/index.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const HEADER = '| Phase | Milestone | Plans Complete | Status | Completed |\n| --- | --- | --- | --- | --- |';
const table = (rows) => `${HEADER}\n${rows.map(([p, ms, status]) => `| ${p} | ${ms} | 1/1 | ${status} | - |`).join('\n')}\n`;
const REAL = table([['3. Alpha', 'v2.0', 'Complete'], ['4. Beta', 'v2.0', 'In Progress'], ['5. Gamma', 'v2.0', 'Not started']]);
const DECOY = table([['7. Decoy A', 'v2.0', 'Complete'], ['8. Decoy B', 'v2.0', 'Complete']]);
const phaseCells = (rows) => rows.map((r) => r['Phase']);

describe('#5761 owner: where the Progress table is', () => {
  test('locates the table under ## Progress and reports the section range', () => {
    const content = `# Roadmap\n\n## Progress\n\n${REAL}\n## Later\n`;
    const { table: t, rows, section } = locateRoadmapProgress(content);
    assert.deepEqual(phaseCells(rows), ['3. Alpha', '4. Beta', '5. Gamma']);
    assert.equal(t.columns.includes('Milestone'), true);
    assert.equal(content.slice(section.start, section.start + 11), '## Progress');
    assert.equal(content.slice(section.end, section.end + 8), '## Later');
  });

  test('## Progress Tracker is a Progress heading', () => {
    const { rows } = locateRoadmapProgress(`## Progress Tracker\n\n${REAL}`);
    assert.equal(rows.length, 3);
  });

  test('a ## Progress inside a fenced block is ignored; the real section wins', () => {
    const content = `# Roadmap\n\n\`\`\`md\n## Progress\n\`\`\`\n\n${DECOY}\n## Progress\n\n${REAL}`;
    assert.deepEqual(phaseCells(locateRoadmapProgress(content).rows), ['3. Alpha', '4. Beta', '5. Gamma']);
  });

  test('a fenced ## Progress alone makes the document headingless (whole-document fallback)', () => {
    const content = `\`\`\`md\n## Progress\n\`\`\`\n\n${REAL}`;
    const loc = locateRoadmapProgress(content);
    assert.equal(loc.section, null);
    assert.equal(loc.rows.length, 3);
  });

  test('#2012 decoy: a same-column table before ## Progress is not the Progress table', () => {
    const content = `## Notes\n\n${DECOY}\n## Progress\n\n${REAL}`;
    assert.deepEqual(phaseCells(locateRoadmapProgress(content).rows), ['3. Alpha', '4. Beta', '5. Gamma']);
  });

  test('a Progress section with no matching table does not fall through to a later table', () => {
    const content = `## Progress\n\nnothing tracked yet\n\n## Notes\n\n${REAL}`;
    const loc = locateRoadmapProgress(content);
    assert.equal(loc.table, null);
    assert.deepEqual(loc.rows, []);
  });

  test('## Progressive and ### Progress are not Progress headings', () => {
    assert.equal(findProgressSection(`## Progressive Enhancement\n\n${REAL}`), null);
    assert.equal(findProgressSection(`### Progress\n\n${REAL}`), null);
    // By default the Progress section is a level-2 heading; the archive-span probe widens it with `levels` (below).
    assert.equal(findProgressSection(`# Progress\n\n${REAL}`), null);
    assert.equal(findProgressSection('Progress is made.\n| Progress |\n'), null);
  });

  // The archive-span probe (roadmap-parser `scanArchiveSpans`) always took a level-1 `# Progress`
  // as a Progress heading too; epic #5692 promises no behavior change for existing ROADMAP files.
  test('levels: [1, 2] also finds a level-1 # Progress; ### and an in-prose mention still do not match', () => {
    const levels = [1, 2];
    assert.notEqual(findProgressSection(`# Progress\n\n${REAL}`, { levels }), null);
    assert.notEqual(findProgressSection(`## Progress\n\n${REAL}`, { levels }), null);
    assert.equal(findProgressSection(`### Progress\n\n${REAL}`, { levels }), null);
    assert.equal(findProgressSection(`# Progressive\n\n${REAL}`, { levels }), null);
    assert.equal(findProgressSection(`\`\`\`md\n# Progress\n\`\`\`\n`, { levels }), null);
  });

  // The owner's heading rule is CommonMark's (the sectionizer's), shared by every reader: up to three
  // leading spaces still make a heading. The pre-owner readers matched column zero only; this is
  // the one rule the epic unifies them on, pinned here so it cannot drift per reader.
  test('an ATX heading indented up to three spaces is a Progress heading; four spaces is code', () => {
    assert.notEqual(findProgressSection(`   ## Progress\n\n${REAL}`), null);
    assert.equal(findProgressSection(`    ## Progress\n\n${REAL}`), null);
    assert.notEqual(findProgressSection(` # Progress\n\n${REAL}`, { levels: [1, 2] }), null);
  });

  test('a ## Progress heading inside an HTML comment is no heading; a `<!--` inside a fence is no comment', () => {
    const commented = '<!--\n## Progress\n\nexample\n-->\n';
    const real = `## Progress\n\n${REAL}`;
    for (const content of [`${commented}\n${real}`, `${real}\n${commented}`, `\`\`\`md\n<!--\n\`\`\`\n\n${real}`]) {
      const section = findProgressSection(content);
      assert.equal(section?.start, content.lastIndexOf('## Progress\n\n|'), content);
    }
    assert.equal(findProgressSection(commented), null);
    assert.equal(findProgressSection(commented, { active: { start: 0, end: commented.length } }), null);
  });

  // The workstream inventory always read a milestone table that sits outside an existing
  // `## Progress` section; the section-scoped default (derive, state contract) still does not.
  test("sectionMiss: 'document' reads a table outside a table-less Progress section; the default does not", () => {
    const content = `## Progress\n\nnothing tracked yet\n\n## Notes\n\n${REAL}`;
    assert.equal(locateRoadmapProgress(content).table, null);
    const loc = locateRoadmapProgress(content, { sectionMiss: 'document' });
    assert.deepEqual(phaseCells(loc.rows), ['3. Alpha', '4. Beta', '5. Gamma']);
    assert.notEqual(loc.section, null, 'the section is still reported');
  });

  // Pre-owner the inventory probed `Phase|Milestone` over the whole document before it looked for
  // `Phase|Plans Complete`, so a milestone table anywhere beat a flat table in the section.
  test("sectionMiss: 'document' probes each column set over the section and then the document, in order", () => {
    const flat = '| Phase | Plans Complete | Status | Completed |\n| --- | --- | --- | --- |\n| 1. A | 1/1 | Complete | - |\n';
    const content = `## Progress\n\n${flat}\n## Notes\n\n${REAL}`;
    const columns = [['Phase', 'Milestone'], ['Phase', 'Plans Complete']];
    assert.deepEqual(phaseCells(locateRoadmapProgress(content, { columns, sectionMiss: 'document' }).rows), ['3. Alpha', '4. Beta', '5. Gamma']);
    assert.deepEqual(phaseCells(locateRoadmapProgress(content, { columns }).rows), ['1. A'], 'the default stays section-scoped');
  });

  test("sectionMiss: 'document' never overrides a Progress section that holds its own table (#2012 decoy stays avoided)", () => {
    const content = `## Notes\n\n${DECOY}\n## Progress\n\n${REAL}`;
    assert.deepEqual(phaseCells(locateRoadmapProgress(content, { sectionMiss: 'document' }).rows), ['3. Alpha', '4. Beta', '5. Gamma']);
  });

  test('CRLF content resolves like LF content', () => {
    const lf = `## Progress\n\n${REAL}`;
    assert.deepEqual(
      phaseCells(locateRoadmapProgress(lf.replace(/\n/g, '\r\n')).rows),
      phaseCells(locateRoadmapProgress(lf).rows),
    );
  });

  test('#5221 shape: a stray </details> after the Progress section does not hide the table', () => {
    const content = `## Progress\n\n${REAL}\n## Backlog\n\n<details><summary>old</summary>\n\nquote\n\n</details>\n`;
    assert.equal(locateRoadmapProgress(content).rows.length, 3);
  });

  test('column sets are probed in order: the first set with a table wins', () => {
    const flat = '| Phase | Plans Complete | Status | Completed |\n| --- | --- | --- | --- |\n| 1. A | 1/1 | Complete | - |\n';
    const content = `## Progress\n\n${flat}\n${REAL}`;
    const milestoneFirst = locateRoadmapProgress(content, { columns: [['Phase', 'Milestone'], ['Phase', 'Plans Complete']] });
    assert.equal(milestoneFirst.rows.length, 3);
    const flatFirst = locateRoadmapProgress(content, { columns: [['Phase', 'Plans Complete']] });
    assert.equal(flatFirst.rows.length, 1);
  });
});

describe('#5165 owner: the milestone slice', () => {
  const content = `## Progress\n\n${table([['1. Old', 'v1.0', 'Complete'], ['2. Cur', 'v1.1', 'In Progress'], ['3. Next', 'V1.1', 'Not started']])}`;

  test('milestone identity, not spelling: v1.1, V1.1, 1.1 and decorated cells are one milestone', () => {
    for (const spelling of ['v1.1', 'V1.1', ' 1.1 ', '**v1.1**', '`v1.1`']) {
      assert.deepEqual(phaseCells(locateRoadmapProgress(content, { milestone: spelling }).rows), ['2. Cur', '3. Next'], spelling);
    }
    assert.notEqual(normalizeMilestoneToken('v1.10'), normalizeMilestoneToken('v1.1'));
  });

  test('no milestone keeps every row; a table without the column keeps the whole table; no match is an empty slice', () => {
    assert.equal(locateRoadmapProgress(content).rows.length, 3);
    const flat = '## Progress\n\n| Phase | Plans Complete | Status | Completed |\n| --- | --- | --- | --- |\n| 1. A | 1/1 | Complete | - |\n';
    assert.equal(locateRoadmapProgress(flat, { milestone: 'v9' }).rows.length, 1);
    assert.deepEqual(locateRoadmapProgress(content, { milestone: 'v9.9' }).rows, []);
  });

  test('deriveProgressFromRoadmap counts only the named milestone', () => {
    const d = deriveProgressFromRoadmap(content, 'v1.1');
    assert.equal(d.totalPhases, 2);
    assert.equal(d.completedPhases, null);
    assert.equal(deriveProgressFromRoadmap(content, 'v1.0').completedPhases, 1);
  });
});

// ── Reader agreement ────────────────────────────────────────────────────────
// Every fixture's expected Progress table is what the OWNER returns. Each reader
// is reduced to "the phase numbers it believes are in the Progress table" and
// compared. `check` returns the names of fixtures where the reader disagrees.
const CORPUS = {
  plain: `# Roadmap\n\n## Progress\n\n${REAL}`,
  tracker: `# Roadmap\n\n## Progress Tracker\n\n${REAL}`,
  'decoy-before': `# Roadmap\n\n## Notes\n\n${DECOY}\n## Progress\n\n${REAL}`,
  'fenced-heading-first': `# Roadmap\n\n\`\`\`md\n## Progress\n\`\`\`\n\n${DECOY}\n## Progress\n\n${REAL}`,
  headingless: `# Roadmap\n\n${REAL}`,
};
const phaseNumbers = (rows) => rows.map((r) => /^\d+/.exec(r['Phase'])[0]);
const expectedFor = (content) => phaseNumbers(locateRoadmapProgress(content).rows);

function check(reader) {
  return Object.entries(CORPUS)
    .filter(([, content]) => JSON.stringify(reader(content)) !== JSON.stringify(expectedFor(content)))
    .map(([name]) => name);
}

describe('#5761 readers agree with the owner', () => {
  let tmp;
  beforeEach(() => { tmp = createFixture(); });
  afterEach(() => cleanup(tmp));

  const viaDerive = (content) => {
    // total + complete counts are enough to tell the REAL table from the decoy (3 vs 2 rows)
    const d = deriveProgressFromRoadmap(content, 'v2.0');
    return [d.totalPhases, d.completedPhases];
  };
  const derivedExpectation = (content) => {
    const rows = locateRoadmapProgress(content, { milestone: 'v2.0' }).rows;
    return [rows.length || null, rows.filter((r) => r['Status'] === 'Complete').length || null];
  };

  test('deriveProgressFromRoadmap', () => {
    for (const [name, content] of Object.entries(CORPUS)) {
      assert.deepEqual(viaDerive(content), derivedExpectation(content), name);
    }
  });

  test('buildStateContract phases', () => {
    const viaContract = (content) => {
      fs.mkdirSync(path.join(tmp, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), content);
      return buildStateContract(stubProjectContext(tmp), { now: () => 0, classify: () => ({ actions: [], recommended: null, summary: '' }) })
        .phases.map((p) => p.number);
    };
    assert.deepEqual(check(viaContract), []);
  });

  test('workstream inventory denominator', () => {
    let n = 0;
    const viaInventory = (content) => {
      const name = `ws-${n++}`;
      const wsDir = seedWorkstream(tmp, { name });
      fs.writeFileSync(path.join(wsDir, 'STATE.md'), 'milestone: v2.0\nstatus: executing\n');
      fs.writeFileSync(path.join(wsDir, 'ROADMAP.md'), content);
      const inv = inspectWorkstream(resolveProjectContext(tmp), name, { active: null });
      return Array.from({ length: inv.roadmap_phase_count }, () => '#');
    };
    const expectedCount = (content) => Array.from({ length: expectedFor(content).length }, () => '#');
    for (const [name, content] of Object.entries(CORPUS)) {
      assert.deepEqual(viaInventory(content), expectedCount(content), name);
    }
  });

  // Epic #5692 promises no behavior change for existing ROADMAP files: the inventory read a
  // milestone table that sits outside an existing `## Progress` section before the owner, and still does.
  test('workstream inventory still reads a milestone table outside a table-less ## Progress section', () => {
    const wsDir = seedWorkstream(tmp, { name: 'ws-outside' });
    fs.writeFileSync(path.join(wsDir, 'STATE.md'), 'milestone: v2.0\nstatus: executing\n');
    fs.writeFileSync(path.join(wsDir, 'ROADMAP.md'), `## Progress\n\nnothing tracked yet\n\n## Notes\n\n${REAL}`);
    assert.equal(inspectWorkstream(resolveProjectContext(tmp), 'ws-outside', { active: null }).roadmap_phase_count, 3);
  });

  test('positive control: a deliberately divergent reader goes red', () => {
    // The pre-owner workstream-inventory shape: first matching table in the whole document.
    const divergent = (content) => phaseNumbers(findTableWithColumns(content, ['Phase', 'Milestone']).rows);
    const red = check(divergent);
    assert.ok(red.includes('decoy-before'), `divergent reader must disagree on the decoy fixture, got ${JSON.stringify(red)}`);
    assert.ok(red.length > 0);
    // And a reader that delegates to the owner is green on the same corpus.
    assert.deepEqual(check((content) => phaseNumbers(locateRoadmapProgress(content).rows)), []);
  });
});

// ── #6643: the Phase cell grammar has one owner ─────────────────────────────
// `N`, `N.`, `N:`, `Phase N`, `Phase N.`, `Phase N:` (each optionally followed by a name) are one phase's cell.
// The readers count a row by it and the writers (`phase complete`, `roadmap update-plan-progress`, the order scan
// of `phase add`/`insert`/`complete`) find the row by it, so a spelling cannot be written that the readers ignore.
describe('#6643 Progress Phase cell grammar: parser, readers and writer matcher agree', () => {
  const PLAIN_HEADER = '| Phase | Plans Complete | Status | Completed |\n| --- | --- | --- | --- |';
  const roadmapWith = (cell) => `## Progress\n\n${PLAIN_HEADER}\n| ${cell} | 1/1 | Complete | 2026-01-01 |\n`;
  // [cell, the phase id it names, or null when it names none]
  const SPELLINGS = [
    ['3', '3'], ['3.', '3'], ['3:', '3'], ['Phase 3', '3'], ['Phase 3.', '3'], ['Phase 3:', '3'],
    ['3. C', '3'], ['3: C', '3'], ['3 C', '3'], ['Phase 3. C', '3'], ['Phase 3: C', '3'], ['phase 3: C', '3'], ['PHASE 3 C', '3'],
    ['03. C', '03'], ['Phase 03: C', '03'],
    ['3.1', '3.1'], ['3.1. X', '3.1'], ['3.1: X', '3.1'], ['Phase 3.1: X', '3.1'],
    ['30. Z', '30'], ['30:', '30'], ['Phase 30: Z', '30'], ['Phase 31', '31'],
    // #6643 owner rulings: a trailing dash or parenthetical note still names the phase.
    ['Phase 3 — notes', '3'], ['Phase 3 (deferred)', '3'], ['3 phases left', '3'],
    // A hand-decorated cell (emphasis, strike-through, a whole-cell link) names its bare spelling's phase.
    ['**3.** C', '3'], ['**Phase 3:** C', '3'], ['**Phase 3** C', '3'], ['~~3. C~~', '3'], ['[3. C](#p3)', '3'], ['*3.* C', '3'],
    ['__3.__ C', '3'], ['**3.1.** X', '3.1'], ['[Phase 30: Z](#p30)', '30'],
    // Emphasis around the `Phase` word, the id, or both is read through; a single `*`/`_` after the word or around the id is not.
    ['Phase **3**', '3'], ['**Phase** 3', '3'], ['__Phase__ 3', '3'], ['Phase ~~3~~', '3'], ['Phase ** 3', '3'], ['~~Phase~~ 3', '3'],
    ['Phase **3.** C', '3'], ['**Phase** **3:** C', '3'], ['**Phase** 30', '30'],
    ['*Phase* 3', null], ['Phase *3*', null], ['Phase _3_', null], ['**Phase**3', null],
    ['Phase3: C', null], ['Phase: C', null], ['Phase C', null], ['P3', null], ['Three', null], ['', null], ['Phase', null],
    // A letter-suffixed id is one id (the phase-id owner's token grammar), so `phase complete 3A` and the readers meet on one row.
    ['3A. Q', '3A'], ['3A', '3A'], ['**3A.** Q', '3A'], ['Phase 3A: Q', '3A'], ['3A.1. Q', '3A.1'],
    // The writers' row finder refuses these; the readers still take the leading number (`3)`, `3—`, `3-`), as before #6643.
    ['3) C', null, '3'], ['3—C', null, '3'], ['3-', null, '3'], ['3- C', null, '3'], ['`3.` C', null],
    // A dash that joins the id to the name is a separator, not a phase id and not the name's first word.
    ['3 - X', '3'], ['3 – X', '3'], ['3 — X', '3'], ['3 (deferred)', '3'],
    // The writer's leading decoration is the parser's, not a looser one: a lone `~`, a `[` that opens no whole link and a stray `]` name no
    // phase (the parser drops `**`/`__`/`~~` pairs, a leading `*`/`_` run, and a whole `[text](url)` link, nothing else).
    ['~3', null], ['~30', null], ['~3.1', null], ['~3A', null], ['~3. C', null], ['~3~', null], ['~Phase 3', null], ['~*3', null], ['*~3', null],
    ['[3', null], ['[3A', null], ['[3. C', null], ['[3. C]', null], ['[Phase 3', null], ['[*3', null], ['[~3', null], ['[_3', null],
    ['[3]', null], ['[3](x', null], ['[[3](x)', null], ['~[3](x)', null], ['[~3](x)', null], ['3](x)', null, '3'], ['3~', null, '3'],
    // A whole link, a pair run, and a single mark that the parser reads through are found; a single mark before the separator is not (`3*.`).
    ['[3](x)', '3'], ['[3.](x)', '3'], ['[3](x).', '3'], ['[ 3](x)', '3'], ['* [3](x)', '3'], ['**[3](x)**', '3'], ['[Phase 3](x)', '3'],
    ['*Phase** 3', '3'], ['**Phase 3', '3'], ['3*', '3'], ['3.*', '3'], ['3**.', '3'], ['3*.', null, '3'], ['3***.', null, '3'],
    ['[](x)3', '3'], ['3[](x)', '3'], ['3[](x)](x).[](x)_', null, '3'],
    // A link whose text is only whitespace is an empty link: it names the id behind it, and the marks after it read as after an empty link.
    ['[\t](z)3', '3'], ['[ ](z)3.', '3'], ['[\t](z)*3', '3'], ['[\t](z)**3**', '3'], ['[ ](z)Phase 3', '3'],
    // A link after the id whose text starts with whitespace leaves the id followed by that whitespace once the reader replaces the link by its text.
    ['3.[ Name](url)', '3'], ['3[ Name](url)', '3'], ['Phase 3[ Setup](#s)', '3'], ['**3.**[ C](#c)', '3'], ['3[ -](x)A', '3'], ['[3](x)[ y](z)', '3'],
    ['3[ x', null, '3'], ['3[ x](y', null, '3'],
    // An empty or whitespace-only link between the id and the word after it is a separator (`3[ ](#p3)Three` is phase 3, not an id `3Three`).
    ['3[ ](#p3)Three', '3'], ['3[ ](z)X', '3'], ['3[\t](z)X', '3'], ['3[](z)A', '3'], ['3.[ ](z)X', '3'], ['3[ ](z) X', '3'], ['Phase[ ](z)3', null],
    // Cells a random search found where a hand-kept matcher and the parser disagreed.
    ['[3*](x).', null, '3'], ['[ ](z)3](x)', null, '3'], ['_ __3', '3'], ['~~ **3', '3'], ['3[**](x)', '3'], ['[*](x)3', '3'], ['3**A', '3A'],
    // `*` cannot be part of an id, so a single one between a number and the letter after it (alone, or beside an empty link) is decoration or a separator.
    ['3*X', '3'], ['3*[ ](z)X', '3'], ['3[ ](z)*X', '3'], ['Phase 3*X', '3'], ['3*X Y', '3'], ['3.1*X', '3.1'],
    ['3*.', null, '3'], ['3*1', null, '3'], ['3**', '3'],
    // Digit-led custom ids that carry `_`. Under default naming with no heading that declares them, state.json and the
    // progress counter read the leading number.
    ['3_X', '3_X', '3'], ['3_[ ](z)X', '3_X', '3'], ['3[ ](z)_X', '3_X', '3'], ['2_FA. Name', '2_FA', '2'],
  ];
  // The one reader that differs: under default naming the workstream inventory keys through `phaseKeyFromProse`, which
  // drops `_` as emphasis. The base gives the same values, except for `3_[ ](z)X` and `3[ ](z)_X`, which it keys as `03`.
  const WS_DEFAULT_EXCEPTIONS = new Map([['3_X', ['03X']], ['3_[ ](z)X', ['03X']], ['3[ ](z)_X', ['03X']], ['2_FA. Name', []]]);
  // `milestone-prefixed` ids carry one `-NN` segment; under the default convention that cell names no phase.
  // The optional third element is the id the readers take under the default convention: the cell's leading integer (#5626).
  const MILESTONE_ONLY = [['3-01. X', '3-01', '3'], ['Phase 3-01: X', '3-01'], ['3-01: X', '3-01', '3'], ['3-01', '3-01', '3']];
  const CONVENTIONS = [null, 'milestone-prefixed'];
  // [cell, the parser's id, the readers' id when it differs]
  const rowsFor = (convention) => [
    ...SPELLINGS,
    ...MILESTONE_ONLY.map(([cell, id, leading]) => (convention === 'milestone-prefixed' ? [cell, id] : [cell, null, leading])),
  ];
  // The token a `- [ ] **Phase N:` checklist entry carries (`3`, `P3`, `3A`, `3-01`, `3.1`), restated here independently of the source.
  const CHECKLIST_TOKEN_RE = /^(?:Phase[ \t]+)?([A-Za-z]?\d+[A-Z]?(?:[.-]\d+)*)(?![\w-])(?=[.:]?(?:\s|$))/i;
  const escapeRe = (id) => `0*${idRe(id.replace(/^0+(?=\d)/, ''))}`;
  // Readers count a `Phase N` cell; the writers deliberately refuse it (#4247/#4947), decorated or not.
  const wordLed = (cell) => /^[^\p{L}\p{N}]*phase(?![a-z])/iu.test(cell.replace(/\[([^[\]]*)\]\([^()]*\)/g, '$1'));

  test('parseProgressPhaseCell names the id of every accepted spelling and rejects the rest', () => {
    for (const [cell, id] of SPELLINGS) {
      assert.equal(parseProgressPhaseCell(cell)?.id ?? null, id, JSON.stringify(cell));
      assert.equal(parseProgressPhaseCell(cell, { convention: 'milestone-prefixed' })?.id ?? null, id, `milestone-prefixed ${JSON.stringify(cell)}`);
    }
    assert.deepEqual(parseProgressPhaseCell('Phase 3: Build the thing'), { id: '3', name: 'Build the thing' });
    assert.deepEqual(parseProgressPhaseCell('  3  '), { id: '3', name: '' });
  });

  test('a joining dash is not part of the name; a parenthetical or a word is', () => {
    assert.equal(parseProgressPhaseCell('3 - X')?.name, 'X');
    assert.equal(parseProgressPhaseCell('3 – X')?.name, 'X');
    assert.equal(parseProgressPhaseCell('3 — X')?.name, 'X');
    assert.equal(parseProgressPhaseCell('Phase 3 — notes')?.name, 'notes');
    assert.equal(parseProgressPhaseCell('3 -')?.name, '');
    assert.equal(parseProgressPhaseCell('3 (deferred)')?.name, '(deferred)');
    assert.equal(parseProgressPhaseCell('3 phases left')?.name, 'phases left');
    assert.equal(parseProgressPhaseCell('3. Build - the thing')?.name, 'Build - the thing');
  });

  test('decoration (emphasis, strike-through, a link wrapper) is read through, not written over', () => {
    assert.deepEqual(parseProgressPhaseCell('**Phase 3:** Build'), { id: '3', name: 'Build' });
    assert.deepEqual(parseProgressPhaseCell('[3. Build](#p3)'), { id: '3', name: 'Build' });
    assert.deepEqual(parseProgressPhaseCell('~~3. Build~~'), { id: '3', name: 'Build' });
    assert.equal(parseProgressPhaseCell('**Note**'), null);
  });

  test('a run of link openers names no phase at limit-1, limit and limit+1 (the link wrapper is read once per opener)', () => {
    for (const limit of [64, 4096]) {
      for (const n of [limit - 1, limit, limit + 1]) {
        assert.equal(parseProgressPhaseCell('['.repeat(n)), null, `[ x${n}`);
        assert.equal(parseProgressPhaseCell('[a]('.repeat(n)), null, `[a]( x${n}`);
        assert.equal(parseProgressPhaseCell(`${'['.repeat(n)}3`), null, `[ x${n} then 3`);
      }
    }
    assert.deepEqual(parseProgressPhaseCell(`[3. Build](#p3)${'['.repeat(4097)}`)?.id, '3');
  });

  test('a run of emphasis marks names no phase at limit-1, limit and limit+1 (the mark pair is matched from the cell start only)', () => {
    for (const limit of [64, 20000]) {
      for (const n of [limit - 1, limit, limit + 1]) {
        for (const unit of ['_', '*', '_2', '*2']) {
          assert.equal(parseProgressPhaseCell(unit.repeat(n)), null, `${unit} x${n}`);
        }
      }
    }
  });

  test('a whole link is read through once; a nested opener, an unclosed url or a stray bracket is no link', () => {
    for (const [cell, id] of [
      ['[3](x)', '3'], ['[3. C](#p3)', '3'], ['[ 3](x)', '3'], ['3[ C](x)', '3'],
      ['[[3](x)', null], ['[3](x(y)', null], ['[3](x', null], ['3](x)', null], ['[3]', null], ['[a [3](x)', null], ['3[a(b)](c)', null],
    ]) {
      assert.equal(parseProgressPhaseCell(cell)?.id ?? null, id, JSON.stringify(cell));
    }
  });

  test('property: wrapping a cell in one link names the same phase as the bare cell', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('a', ' ', '3', '.', ':', '*', '_', '~', '-', 'C'), { maxLength: 10 }).map((chars) => chars.join('')),
      (text) => {
        fc.pre(!/^\s/.test(text));
        assert.equal(parseProgressPhaseCell(`[${text}](#u)`)?.id ?? null, parseProgressPhaseCell(text)?.id ?? null, text);
      },
    ), { numRuns: 500 });
  });

  test('a whitespace-only or empty link between the id and the word after it is a separator, not part of the id', () => {
    for (const cell of ['3[ ](#p3)Three', '3[ ](z)X', '3[\t](z)X', '3[](z)X', '3.[ ](z)X', '3[ ](z) X', '3[ ](z)', '3[  ](z)X',
      '3[ ](#p3)**Three**', '**3**[ ](#p3)Three', '3**[ ](z)X']) {
      assert.equal(parseProgressPhaseCell(cell)?.id, '3', JSON.stringify(cell));
      assert.equal(progressPhaseCellRe('3').test(cell), true, JSON.stringify(cell));
      assert.equal(progressPhaseCellRe('3Three').test(cell), false, `${JSON.stringify(cell)} is not the id 3Three`);
    }
    assert.deepEqual(parseProgressPhaseCell('3[ ](#p3)Three'), { id: '3', name: 'Three' });
    assert.equal(parseProgressPhaseCell('Phase[ ](z)3'), null, 'the Phase word needs real whitespace before the id');
    // A single `*` or `_` beside the link is not a separator position: the link is dropped and the cell reads as its bare spelling.
    for (const [cell, bare] of [['3*[ ](z)X', '3*X'], ['3_[ ](z)X', '3_X'], ['3[ ](z)_X', '3_X'], ['3[ ](z)*X', '3*X'], ['3\u0001X', '3X']]) {
      assert.deepEqual(parseProgressPhaseCell(cell), parseProgressPhaseCell(bare), JSON.stringify(cell));
    }
    // ...the bare `3*X` is phase 3 named `X` (`*` cannot be part of an id)...
    for (const cell of ['3*X', '3*[ ](z)X', '3[ ](z)*X']) {
      assert.deepEqual(parseProgressPhaseCell(cell), { id: '3', name: 'X' }, JSON.stringify(cell));
      assert.equal(progressPhaseCellRe('3').test(cell), true, JSON.stringify(cell));
      assert.equal(progressPhaseCellRe('3_X').test(cell), false, `${JSON.stringify(cell)} is not the id 3_X`);
    }
    // ...and `3_X` is its own custom id, not phase 3.
    for (const cell of ['3_X', '3_[ ](z)X', '3[ ](z)_X']) {
      assert.equal(parseProgressPhaseCell(cell)?.id, '3_X', JSON.stringify(cell));
      assert.equal(progressPhaseCellRe('3').test(cell), false, `${JSON.stringify(cell)} is not phase 3`);
      assert.equal(progressPhaseCellRe('3_X').test(cell), true, JSON.stringify(cell));
    }
    assert.equal(parseProgressPhaseCell('2_FA. Name')?.id, '2_FA');
    assert.equal(progressPhaseCellRe('2_FA').test('2_FA. Name'), true);
    assert.equal(progressPhaseCellRe('2').test('2_FA. Name'), false, '2_FA is not phase 2');
    // A link is read as its text, so `3[Name](url)` is the bare `3Name`: a digit-led custom id, like `2_FA`, not phase 3.
    assert.equal(parseProgressPhaseCell('3[Name](url)')?.id, '3Name');
    assert.equal(parseProgressPhaseCell('3Name')?.id, '3Name');
    assert.equal(progressPhaseCellRe('3').test('3[Name](url)'), false, '3Name is not phase 3');
    assert.equal(parseProgressPhaseCell('3.1*X')?.id, '3.1');
    assert.equal(progressPhaseCellRe('3\\.1').test('3.1*X'), true);
  });

  test('the convention decides the `-NN` segment: `3-01` is one id under milestone-prefixed and no phase otherwise', () => {
    assert.equal(parseProgressPhaseCell('3-01. X'), null);
    assert.equal(parseProgressPhaseCell('3-01. X', { convention: 'bracket' }), null);
    assert.deepEqual(parseProgressPhaseCell('3-01. X', { convention: 'milestone-prefixed' }), { id: '3-01', name: 'X' });
    assert.equal(progressRowPhaseId('| 3-01. X | 1/1 | Complete | - |'), null);
    assert.equal(progressRowPhaseId('| 3-01. X | 1/1 | Complete | - |', { convention: 'milestone-prefixed' }), '3-01');
  });

  test('the writer matcher accepts a cell exactly when the parser names that id and no `Phase` word leads it (3 is not 30, not 3.1, not 3A)', () => {
    for (const [cell, id] of SPELLINGS) {
      for (const want of ['3', '30', '3.1', '31', '3A']) {
        const writerMatches = progressPhaseCellRe(escapeRe(want)).test(cell.trim());
        const parserNames = id !== null && !wordLed(cell) && id.replace(/^0+(?=\d)/, '') === want;
        assert.equal(writerMatches, parserNames, `${JSON.stringify(cell)} as phase ${want}`);
      }
    }
  });

  // #6643 reader parity: every reader of the Progress `Phase` cell, under each convention, names the phase the parser
  // names and no other: derive (the progress counters), the state contract (state.json `phases`), the workstream
  // inventory's row keys, `roadmap analyze`'s `roadmap_record` and the order scan the writers use. The one difference:
  // under the default convention the readers take the leading integer of a `3-01` cell, which the order scan does not.
  test('every reader counts the rows the parser accepts, plus the leading integer of `3-01`, under both conventions', () => {
    for (const convention of CONVENTIONS) {
      const tmp = createFixture({ planning: true, git: false });
      try {
        if (convention !== null) fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify({ phase_id_convention: convention }));
        for (const [cell, id, readerId = id] of rowsFor(convention)) {
          if (cell === '') continue; // an empty cell is not a table row any reader could see
          const label = `${convention ?? 'default'} ${JSON.stringify(cell)}`;
          const content = roadmapWith(cell);
          const derived = deriveProgressFromRoadmap(content, null, convention);
          fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${content}`);
          const listed = buildStateContract(resolveProjectContext(tmp), { now: () => 0, classify: () => ({ actions: [], recommended: null, summary: '' }) })
            .phases.map((p) => p.number);
          const wsKeys = parseRoadmapProgressRows(content, undefined, convention).map((r) => r.key);
          const analyzed = runGsdTools('roadmap analyze', tmp);
          assert.ok(analyzed.success, `roadmap analyze failed: ${analyzed.error}`);
          const recorded = Object.keys(JSON.parse(analyzed.output).roadmap_record);
          assert.equal(derived.totalPhases, readerId === null ? null : 1, `derive: ${label}`);
          assert.equal(derived.completedPhases, readerId === null ? null : 1, `derive complete: ${label}`);
          assert.deepEqual(listed, readerId === null ? [] : [readerId], `state.json phases: ${label}`);
          const wsWant = WS_DEFAULT_EXCEPTIONS.get(cell) ?? (readerId === null ? [] : [phaseKeyFromToken(readerId)]);
          assert.deepEqual(wsKeys, wsWant, `workstream inventory key: ${label}`);
          // `roadmap_record` also keeps a cell the parser rejects when the checklist entry's own token grammar reads it
          // (`P3`, `3-01` under the default convention), so the ship gate sees a row the checklist reads as complete.
          const checklistToken = CHECKLIST_TOKEN_RE.exec(cell.trim())?.[1];
          const expectedRecord = id !== null ? [id.replace(/^0+(?=\d)/, '')] : checklistToken === undefined ? [] : [checklistToken];
          assert.deepEqual(recorded, expectedRecord, `roadmap analyze record: ${label}`);
          assert.equal(progressRowPhaseId(`| ${cell} | 1/1 | Complete | 2026-01-01 |`, { convention }), id, `order scan: ${label}`);
        }
      } finally {
        cleanup(tmp);
      }
    }
  });

  // `phase_naming: custom` ids that the numeric grammar does not name: a digit-led one (`2FA`, valid per
  // docs/reference/custom-phase-ids.md), a letter-suffixed one (`7B`) and a letter-led numeric one (`P3`). Every reader that
  // reads a custom id reads these the way the base did, and `roadmap_record` reads them like the checklist does.
  test('under phase_naming custom, 2FA / 7B / P3 rows are read by derive, state.json, the workstream inventory and roadmap_record', () => {
    const tmp = createFixture({ planning: true, git: false });
    try {
      fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify({ phase_naming: 'custom' }));
      const declared = '- [ ] **Phase 2FA: X**\n- [ ] **Phase 7B: Y**\n- [ ] **Phase P3: Z**\n- [ ] **Phase 2_FA: X**\n- [ ] **Phase 3_X: Y**\n- [ ] **Phase 3Name: Z**\n- [ ] **Phase Phase-1: X**\n- [ ] **Phase PHASE-2FA: Y**\n';
      const directoryContext = phaseDirectoryContext({ phase_naming: 'custom' }, declared, ['2FA', '7B', 'P3', '2_FA', '3_X', '3Name', 'Phase-1', 'PHASE-2FA']);
      // [cell, derive total, state.json numbers, workstream keys, roadmap_record keys]
      const CASES = [
        ['2FA. X', 1, ['2FA'], ['2FA'], ['2FA']],
        ['Phase 2FA: X', 1, ['2FA'], ['2FA'], ['2FA']],
        ['7B. Y', 1, ['7B'], ['07B'], ['7B']],
        ['P3. Z', null, [], ['P3'], ['P3']],
        ['P3', null, [], ['P3'], ['P3']],
        // `_` is part of the id, not emphasis: every reader keys it whole.
        ['2_FA. X', 1, ['2_FA'], ['2_FA'], ['2_FA']],
        ['3_X. Y', 1, ['3_X'], ['3_X'], ['3_X']],
        // Digit-led like `2_FA`; the workstream key is the directory context's upper-cased form of the id.
        ['3[Name](url)', 1, ['3Name'], ['3NAME'], ['3Name']],
        // The declared id decides the workstream key, whichever reading of the cell finds it; `2FA` and `2_FA` are both declared.
        // The other readers take the cell grammar's reading: a mark pair around the id that opens the cell is emphasis
        // and is dropped whole, and it does not name a `Phase-1` or `PHASE-2FA` cell, which only the checklist grammar
        // behind `roadmap_record` reads.
        ['_2FA_ N', 1, ['2FA'], ['2FA'], ['2FA']],
        ['_7B_ N', 1, ['7B'], ['07B'], ['7B']],
        ['_2_FA_ N', 1, ['2_FA'], ['2_FA'], ['2_FA']],
        ['*3_X* N', 1, ['3_X'], ['3_X'], ['3_X']],
        ['Phase-1. N', null, [], ['PHASE-1'], ['Phase-1']],
        ['PHASE-2FA. N', null, [], ['PHASE-2FA'], ['PHASE-2FA']],
        ['2_FA. N', 1, ['2_FA'], ['2_FA'], ['2_FA']],
      ];
      for (const [cell, total, listedWant, wsWant, recordWant] of CASES) {
        const content = roadmapWith(cell);
        fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${content}`);
        const derived = deriveProgressFromRoadmap(content, null, null);
        const listed = buildStateContract(resolveProjectContext(tmp), { now: () => 0, classify: () => ({ actions: [], recommended: null, summary: '' }) })
          .phases.map((p) => p.number);
        const wsKeys = parseRoadmapProgressRows(content, directoryContext, null).map((r) => r.key);
        const analyzed = runGsdTools('roadmap analyze', tmp);
        assert.ok(analyzed.success, `roadmap analyze failed: ${analyzed.error}`);
        const recorded = Object.keys(JSON.parse(analyzed.output).roadmap_record);
        assert.equal(derived.totalPhases, total, `derive: ${cell}`);
        assert.deepEqual(listed, listedWant, `state.json phases: ${cell}`);
        assert.deepEqual(wsKeys, wsWant, `workstream inventory key: ${cell}`);
        assert.deepEqual(recorded, recordWant, `roadmap analyze record: ${cell}`);
      }
    } finally {
      cleanup(tmp);
    }
  });

  // The ship gate (`roadmap_record`) must not read a phase more leniently from one place than from the other: a ticked
  // checklist entry whose Progress row is not Complete is an unfinished phase, whichever spelling the id has.
  test('roadmap_record reads the checklist entry and the Progress row of the same id alike, under the default, milestone-prefixed and custom naming', () => {
    const analyze = (tmp, text) => {
      fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), text);
      const r = runGsdTools('roadmap analyze', tmp);
      assert.ok(r.success, r.error);
      return JSON.parse(r.output).roadmap_record;
    };
    const CASES = [
      [{}, '3-01'], [{}, 'P3'], [{}, '3A'], [{ phase_naming: 'custom' }, 'P3'], [{ phase_naming: 'custom' }, 'AUTH'],
      [{ phase_id_convention: 'milestone-prefixed' }, '3-01'],
    ];
    for (const [config, id] of CASES) {
      const tmp = createFixture({ planning: true, git: false });
      try {
        fs.writeFileSync(path.join(tmp, '.planning', 'config.json'), JSON.stringify(config));
        const label = `${JSON.stringify(config)} ${id}`;
        const checklist = (box) => `# Roadmap\n\n## Phases\n\n- [${box}] **Phase ${id}: X**\n`;
        const progress = (status) => `\n## Progress\n\n${PLAIN_HEADER}\n| ${id}. X | 0/1 | ${status} | - |\n`;
        const checklistOnly = analyze(tmp, checklist('x'));
        const tableOnly = analyze(tmp, `# Roadmap\n${progress('Complete')}`);
        assert.deepEqual(Object.keys(tableOnly), Object.keys(checklistOnly), `the same id is a record from either place: ${label}`);
        assert.deepEqual(analyze(tmp, `${checklist('x')}${progress('Planned')}`), { [Object.keys(checklistOnly)[0]]: false }, `ticked checklist + Planned row is not complete: ${label}`);
        assert.deepEqual(analyze(tmp, `${checklist('x')}${progress('Complete')}`), { [Object.keys(checklistOnly)[0]]: true }, `ticked checklist + Complete row is complete: ${label}`);
      } finally {
        cleanup(tmp);
      }
    }
  });

  test('state.json lists the name without its joining dash', () => {
    const tmp = createFixture({ planning: true, git: false });
    try {
      const names = (cell) => {
        fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), roadmapWith(cell));
        return buildStateContract(resolveProjectContext(tmp), { now: () => 0, classify: () => ({ actions: [], recommended: null, summary: '' }) })
          .phases.map((p) => p.name);
      };
      assert.deepEqual(names('3 – X'), ['X']);
      assert.deepEqual(names('Phase 3 — notes'), ['notes']);
      assert.deepEqual(names('3 (deferred)'), ['(deferred)']);
      assert.deepEqual(names('3'), [null]);
    } finally {
      cleanup(tmp);
    }
  });

  test('positive control: a reader on the pre-owner `/^\\d/` test misses `Phase 3: C`, which the parity check would flag', () => {
    const legacyCounts = (cell) => /^\d/.test(cell.trim());
    const disagrees = SPELLINGS.filter(([cell, id]) => id !== null && legacyCounts(cell) !== true);
    assert.ok(disagrees.some(([cell]) => cell === 'Phase 3: C'));
    assert.equal(deriveProgressFromRoadmap(roadmapWith('Phase 3: C')).totalPhases, 1);
  });

  test('positive control: a second id grammar (digits and dots only) misses `3A. Q`, which the parity check would flag', () => {
    const digitsAndDots = (cell) => /^(?:Phase[ \t]+)?\d+(?:\.\d+)*[.:]?(?=\s|$)/i.test(cell.trim());
    const disagrees = SPELLINGS.filter(([cell, id]) => id !== null && digitsAndDots(cell) !== true);
    assert.ok(disagrees.some(([cell]) => cell === '3A. Q'));
    assert.equal(deriveProgressFromRoadmap(roadmapWith('3A. Q')).totalPhases, 1);
  });

  const idArb = fc.oneof(
    fc.integer({ min: 1, max: 99 }).map(String),
    fc.tuple(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 9 })).map(([a, b]) => `${a}.${b}`),
    fc.tuple(fc.integer({ min: 1, max: 99 }), fc.constantFrom('A', 'B', 'Z')).map(([a, l]) => `${a}${l}`),
  );
  test('property: for any word prefix, separator and name, parser and reader agree on the id, and the writer matcher takes only the bare spelling', () => {
    fc.assert(fc.property(
      fc.constantFrom('', 'Phase ', 'phase ', 'PHASE '),
      idArb,
      fc.constantFrom('', '.', ':'),
      fc.constantFrom('', ' C', ' Build the thing'),
      (word, id, separator, name) => {
        const cell = `${word}${id}${separator}${name}`;
        assert.equal(parseProgressPhaseCell(cell)?.id, id, cell);
        assert.equal(progressRowPhaseId(`| ${cell} | 1/1 | Complete | - |`), id, cell);
        assert.equal(progressPhaseCellRe(idRe(id)).test(cell), word === '', cell);
        // A neighbouring id is never this cell: the id is matched whole.
        const neighbours = [`${id}0`, id.includes('.') ? id.split('.')[0] : `${id}.1`, ...(/[A-Z]$/.test(id) ? [id.slice(0, -1)] : [])];
        for (const other of neighbours) assert.equal(progressPhaseCellRe(idRe(other)).test(cell), false, `${cell} as ${other}`);
        const derived = deriveProgressFromRoadmap(roadmapWith(cell));
        assert.deepEqual([derived.totalPhases, derived.completedPhases], [1, 1], cell);
      },
    ), { numRuns: 200 });
  });

  // The writers' row finder reads decoration around the id exactly as the parser does (`**3.**`). A run of decoration has one
  // way to match, so a failing cell backtracks once per character.
  const DECORATION = ['*', '_', '~'];
  const cellOfDecoration = (n, tail) => `3${'*'.repeat(n)}${tail}`;

  test('property: the row matcher accepts a cell exactly when the parser names phase 3, whatever decoration, brackets and marks surround it', () => {
    const piece = fc.constantFrom(...DECORATION, '.', ':', ' ', ']', ']( x)', '[](x)', '[ ](z)', '[\t](z)', '[ ', '[ x](y)', 'x', '3', 'C', '**', '**[ ](z)', '[ ](z)**');
    fc.assert(fc.property(
      fc.constantFrom('', 'Phase ', '**', '[', '~', '*', '[Phase '),
      fc.array(piece, { maxLength: 12 }),
      (lead, rest) => {
        const cell = `${lead}3${rest.join('')}`.trim();
        assert.equal(progressPhaseCellRe('3').test(cell), !wordLed(cell) && parseProgressPhaseCell(cell)?.id === '3', JSON.stringify(cell));
      },
    ), { numRuns: 500 });
  });

  test('property: for ids 3, 3A, 3.1 and milestone-prefixed 3-1 the matcher accepts a cell exactly when the parser names that id', () => {
    const IDS = [['3', '3', undefined], ['3A', '3A', undefined], ['3\\.1', '3.1', undefined], ['3-1', '3-1', 'milestone-prefixed']];
    const piece = fc.constantFrom('*', '_', '~', '[', ']', '(', ')', ' ', '.', ':', '-', '[](z)', '[ ](z)', ']( x)', '](x)', '**', '**[ ](z)', '[ ](z)**', 'Phase ', 'A', 'x', '1', '3', '3A', '3.1', '3-1');
    fc.assert(fc.property(fc.array(piece, { maxLength: 9 }), (pieces) => {
      const cell = pieces.join('');
      for (const [source, id, convention] of IDS) {
        const parsed = parseProgressPhaseCell(cell, convention === undefined ? {} : { convention });
        assert.equal(progressPhaseCellRe(source).test(cell), !wordLed(cell) && parsed !== null && parsed.id.toLowerCase() === id.toLowerCase(), `${JSON.stringify(cell)} as ${id}`);
      }
    }), { numRuns: 500 });
  });

  test('the row matcher scales linearly in a run of decoration characters (a quadratic matcher takes ~10^10 steps at this size)', () => {
    const re = progressPhaseCellRe('3');
    const LIMIT = 200000;
    // limit-1, limit, limit+1 characters of decoration: the verdict depends on the run's parity, not its length.
    for (const n of [LIMIT - 1, LIMIT, LIMIT + 1]) {
      // A lone `*` ends the id, so an odd run before a word character is phase 3; a run of whole `**` pairs reads `3x`.
      assert.equal(re.test(cellOfDecoration(n, 'x')), n % 2 === 1, `${n} decoration characters then a word character: an odd run ends the id`);
      assert.equal(parseProgressPhaseCell(cellOfDecoration(n, 'x'))?.id === '3', n % 2 === 1, `parser, ${n} decoration characters then a word character`);
      // The reader drops `**` pairs wherever they sit, and a lone `*` only at the end of the id's tail: a run before the `.` is whole pairs or no phase.
      assert.equal(re.test(cellOfDecoration(n, '. C')), n % 2 === 0, `${n} decoration characters, a separator, a name`);
      assert.equal(re.test(`3${'*'.repeat(n)}.${'*'.repeat(n)} C`), n % 2 === 0, `${n} decoration characters either side of the separator`);
      assert.equal(parseProgressPhaseCell(`3${'*'.repeat(n)}.${'*'.repeat(n)} C`)?.id === '3', n % 2 === 0, `parser, ${n} decoration characters either side of the separator`);
      assert.equal(re.test(`3.${'*'.repeat(n)} C`), true, `${n} decoration characters after the separator`);
    }
  });
});
