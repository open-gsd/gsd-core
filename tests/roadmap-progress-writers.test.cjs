/**
 * #5762 (Phase 2 of epic #5692): the Progress WRITERS edit the table the
 * READERS read. `locateRoadmapProgress` (Phase 1, #5761) is the one owner of
 * "which table is the Progress table"; every writer slice now comes from the
 * same owner, so a fenced `## Progress` example, a `## Progress Tracker`
 * heading or a same-column decoy table cannot send a writer to a different
 * table than the one `deriveProgressFromRoadmap`, the state contract and the
 * workstream inventory read. A deliberately divergent writer (the pre-owner
 * regex slice) is run through the same agreement check to prove it can go red.
 */
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { locateRoadmapProgress, editRoadmapProgress, findProgressSection, isProgressHeadingTitle } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
const { updateTraceabilityCell } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { getMilestonePhaseFilter } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { runGsdTools, cleanup } = require('./helpers.cjs');
const { createFixture } = require('./fixtures/index.cjs');

const HEADER = '| Phase | Plans Complete | Status | Completed |\n| --- | --- | --- | --- |';
const rowsOf = (...phases) => phases.map(([n, name, plans = '0/1', status = 'Planned']) => `| ${n}. ${name} | ${plans} | ${status} | - |`).join('\n');
const table = (rows) => `${HEADER}\n${rows}\n`;
const REAL = table(rowsOf([3, 'Alpha'], [4, 'Beta'], [5, 'Gamma']));
const DECOY = table(rowsOf([7, 'Decoy A'], [8, 'Decoy B']));
const phaseNumbers = (rows) => rows.map((r) => /^\d+/.exec(r['Phase'])[0]);

const CORPUS = {
  plain: `# Roadmap\n\n## Progress\n\n${REAL}`,
  tracker: `# Roadmap\n\n## Progress Tracker\n\n${REAL}`,
  'decoy-before': `# Roadmap\n\n## Notes\n\n${DECOY}\n## Progress\n\n${REAL}`,
  'fenced-heading-first': `# Roadmap\n\n\`\`\`md\n## Progress\n\n${DECOY}\`\`\`\n\n## Progress\n\n${REAL}`,
  'fenced-comment-in-section': `# Roadmap\n\n## Progress\n\n\`\`\`sh\n# not a heading\n\`\`\`\n\n${REAL}`,
  headingless: `# Roadmap\n\n${REAL}`,
};
const expectedFor = (content) => phaseNumbers(locateRoadmapProgress(content).rows);

// Each writer is reduced to "the slice it hands to its edit callback". The
// slice must resolve, through the OWNER, to the table the owner locates.
const WRITERS = {
  'editRoadmapProgress': (content, edit) => editRoadmapProgress(content, edit),
  'editProgressTableSlice (roadmap update-plan-progress / phase add / phase complete)': (content, edit) => editProgressTableSlice(content, edit, null),
};

function sliceSeenBy(writer, content) {
  const seen = [];
  const out = writer(content, (scoped) => { seen.push(scoped); return scoped; });
  return { seen, out };
}

function check(writer) {
  return Object.entries(CORPUS)
    .filter(([, content]) => {
      const { seen } = sliceSeenBy(writer, content);
      // An empty expectation would let two empty row lists "agree".
      return expectedFor(content).length === 0 || seen.length !== 1 || JSON.stringify(phaseNumbers(locateRoadmapProgress(seen[0]).rows)) !== JSON.stringify(expectedFor(content));
    })
    .map(([name]) => name);
}

describe('#5762 writers hand their edit the slice the owner locates', () => {
  for (const [name, writer] of Object.entries(WRITERS)) {
    test(`${name}: every corpus fixture`, () => {
      assert.deepEqual(check(writer), []);
    });

    test(`${name}: an identity edit is a lossless splice`, () => {
      for (const [fixture, content] of Object.entries(CORPUS)) {
        assert.equal(sliceSeenBy(writer, content).out, content, fixture);
      }
    });
  }

  test('positive control: the pre-owner regex slice goes red on the fenced heading', () => {
    // The shape every writer carried before the owner: first `## Progress` by regex, fence-blind.
    const divergent = (content, edit) => {
      const m = content.match(/^##[ \t]+Progress\b/im);
      if (!m || m.index === undefined) return edit(content);
      const from = content.slice(m.index);
      const next = from.search(/\n#{1,2}[ \t]/);
      const scoped = next >= 0 ? from.slice(0, next) : from;
      return content.slice(0, m.index) + edit(scoped) + (next >= 0 ? from.slice(next) : '');
    };
    const red = check(divergent);
    assert.ok(red.includes('fenced-heading-first'), `divergent writer must disagree on the fenced fixture, got ${JSON.stringify(red)}`);
    assert.ok(red.includes('fenced-comment-in-section'), `a fenced "# comment" ends the regex slice early, got ${JSON.stringify(red)}`);
  });

  test('a decoy table before ## Progress keeps every byte', () => {
    const content = CORPUS['decoy-before'];
    const out = editRoadmapProgress(content, (s) => s.replace('Planned', 'Done'));
    assert.ok(out.startsWith(`# Roadmap\n\n## Notes\n\n${DECOY}\n## Progress`));
    assert.equal((out.match(/Done/g) || []).length, 1);
  });
});

describe('#5762 owner write side: headingless, active range, edges', () => {
  test("headingless 'whole' edits the document the readers scan; 'skip' never calls edit", () => {
    let calls = 0;
    const whole = editRoadmapProgress(CORPUS.headingless, (s) => { calls += 1; return s.replace('Alpha', 'Edited'); });
    assert.equal(calls, 1);
    assert.ok(whole.includes('Edited'));
    calls = 0;
    const skipped = editRoadmapProgress(CORPUS.headingless, (s) => { calls += 1; return s; }, { headingless: 'skip' });
    assert.equal(calls, 0);
    assert.equal(skipped, CORPUS.headingless);
  });

  test('## Progressive, ### Progress and # Progress are not Progress sections', () => {
    for (const heading of ['## Progressive', '### Progress', '# Progress']) {
      let calls = 0;
      const content = `${heading}\n\n${REAL}`;
      assert.equal(editRoadmapProgress(content, (s) => { calls += 1; return s; }, { headingless: 'skip' }), content, heading);
      assert.equal(calls, 0, heading);
    }
  });

  test('the Progress section in the active range wins over an earlier one (#5553)', () => {
    const first = `## Progress\n\n${table(rowsOf([1, 'Shipped']))}\n## Shipped\n\n`;
    const second = `## Progress\n\n${table(rowsOf([2, 'Active']))}`;
    const content = `${first}${second}`;
    const active = { start: first.length, end: content.length };
    const seenActive = [];
    editRoadmapProgress(content, (s) => { seenActive.push(s); return s; }, { active });
    assert.equal(seenActive.length, 1);
    assert.ok(seenActive[0].includes('Active') && !seenActive[0].includes('Shipped'));
    const seenDefault = [];
    editRoadmapProgress(content, (s) => { seenDefault.push(s); return s; });
    assert.ok(seenDefault[0].includes('Shipped'));
  });

  test('an active range holding no Progress heading falls back to the first one', () => {
    const content = `## Progress\n\n${table(rowsOf([1, 'Only']))}\n## Later\n\ntext\n`;
    const seen = [];
    editRoadmapProgress(content, (s) => { seen.push(s); return s; }, { active: { start: content.indexOf('## Later'), end: content.length } });
    assert.ok(seen[0].includes('Only'));
  });

  test('boundary: a Progress section that is the last thing in the file, with and without a trailing newline', () => {
    for (const tail of ['', '\n']) {
      const content = `# R\n\n## Progress\n\n${HEADER}\n${rowsOf([1, 'Last'])}${tail}`;
      const out = editRoadmapProgress(content, (s) => s.replace('Planned', 'Done'));
      assert.equal(out, content.replace('Planned', 'Done'), JSON.stringify(tail));
    }
  });

  test('the slice ends at an indented or bare ## heading, as the readers do (documented change)', () => {
    for (const next of ['  ## Indented', '##']) {
      const content = `## Progress\n\n${HEADER}\n${rowsOf([1, 'One'])}\n${next}\n\ntail\n`;
      const seen = [];
      editRoadmapProgress(content, (s) => { seen.push(s); return s; });
      assert.ok(!seen[0].includes('tail'), JSON.stringify(next));
    }
  });

  test('exclude drops candidate headings (the bracket remover skips archived milestones)', () => {
    const first = `## Progress\n\n${table(rowsOf([1, 'Archived']))}\n## Next\n\n`;
    const content = `${first}## Progress\n\n${table(rowsOf([2, 'Live']))}`;
    const section = findProgressSection(content, { exclude: (offset) => offset === 0 });
    assert.equal(section.start, first.length);
    assert.ok(isProgressHeadingTitle('Progress (v2.1)') && isProgressHeadingTitle('progress tracker'));
    assert.ok(!isProgressHeadingTitle('Progressive') && !isProgressHeadingTitle('Not Progress'));
  });

  test('CRLF content: the splice adds no bare LF and a CRLF section equals the LF result', () => {
    const lf = CORPUS['decoy-before'];
    const crlf = lf.replace(/\n/g, '\r\n');
    const out = editRoadmapProgress(crlf, (s) => s.replace('Planned', 'Done'));
    assert.ok(!/(?<!\r)\n/.test(out), 'no bare \\n introduced');
    assert.equal(out.replace(/\r\n/g, '\n'), editRoadmapProgress(lf, (s) => s.replace('Planned', 'Done')));
  });

  test('a blank line between the table and the next heading survives a row insert at the section end', () => {
    const content = `## Progress\n\n${HEADER}\n${rowsOf([1, 'One'])}\n\n## Later\n`;
    const out = editProgressTableSlice(content, (s) => `${s.trimEnd()}\n| 2. Two | 0/0 | Not started | - |\n`, null);
    assert.ok(/\| 2\. Two \|[^\n]*\n\n?## Later/.test(out), out);
  });
});

describe('#5762 CLI writers edit the table the readers read', () => {
  let dir;
  beforeEach(() => {
    dir = createFixture();
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n\n# State\n');
  });
  afterEach(() => cleanup(dir));

  // A fenced example `## Progress` (with its own table) sits BEFORE the real section.
  const FENCED = `\`\`\`md\n## Progress\n\n${table(rowsOf([1, 'One'], [2, 'Two'], [3, 'Three']))}\`\`\`\n`;
  const roadmap = () => [
    '# Roadmap',
    '',
    FENCED,
    '### Phase 1: One\n**Goal:** a\n',
    '### Phase 2: Two\n**Goal:** b\n',
    '### Phase 3: Three\n**Goal:** c\n',
    `## Progress\n\n${table(rowsOf([1, 'One'], [2, 'Two'], [3, 'Three']))}`,
  ].join('\n');
  const write = (text) => fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), text);
  const read = () => fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf8');
  const split = (text) => {
    const at = text.lastIndexOf('\n## Progress');
    return { before: text.slice(0, at), real: text.slice(at) };
  };
  const mkdirs = (...names) => names.forEach((n) => fs.mkdirSync(path.join(dir, '.planning', 'phases', n), { recursive: true }));

  test('roadmap update-plan-progress updates the real table and leaves the fenced copy byte-identical', () => {
    mkdirs('01-one', '02-two', '03-three');
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '02-two', '02-01-PLAN.md'), '# plan\n');
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '02-two', '02-01-SUMMARY.md'), '# summary\n');
    write(roadmap());
    const r = runGsdTools(['roadmap', 'update-plan-progress', '2'], dir);
    assert.ok(r.success, r.error);
    const after = split(read());
    assert.equal(after.before, split(roadmap()).before, 'the fenced example must not be edited');
    const row = locateRoadmapProgress(read()).rows.find((x) => x['Phase'].startsWith('2.'));
    assert.equal(row['Plans Complete'].trim(), '1/1');
  });

  test('phase remove deletes the row from the real table and leaves the fenced copy byte-identical', () => {
    mkdirs('01-one', '02-two', '03-three');
    write(roadmap());
    const r = runGsdTools(['phase', 'remove', '2'], dir);
    assert.ok(r.success, r.error);
    const after = split(read());
    assert.equal(after.before.includes('| 2. Two |'), true, 'the fenced example must not be edited (row still present)');
    assert.deepEqual(locateRoadmapProgress(read()).rows.map((x) => x['Phase'].trim()), ['1. One', '2. Three']);
  });

  test('phase remove with no Progress heading edits no table (a Phase|Requirements decoy keeps every byte)', () => {
    mkdirs('01-one', '02-two', '03-three');
    const decoy = '| Phase | Requirements | Count |\n| --- | --- | --- |\n| 2. Two | REQ-1 | 1 |\n';
    const text = `# Roadmap\n\n${decoy}\n### Phase 1: One\n**Goal:** a\n\n### Phase 2: Two\n**Goal:** b\n\n### Phase 3: Three\n**Goal:** c\n`;
    write(text);
    const r = runGsdTools(['phase', 'remove', '2'], dir);
    assert.ok(r.success, r.error);
    assert.ok(read().includes(decoy), 'the decoy table is untouched');
  });

  test('drift-guard phase-status reads a ## Progress Tracker table like every other reader', () => {
    fs.writeFileSync(
      path.join(dir, '.planning', 'STATE.md'),
      "---\ngsd_state_version: '1.0'\nstatus: planning\n---\n\n# Project State\n\n## Current Position\n\nPhase: 3 of 8 (Alpha)\nPlan: 1 of 1 in current phase\nStatus: Phase complete\nLast activity: 2026-08-09 — fixture\n",
    );
    write(`# Roadmap\n\n## Progress Tracker\n\n${table(rowsOf([3, 'Alpha', '1/1', 'Complete']))}`);
    const r = runGsdTools(['drift-guard', 'phase-status', '--phase', '3'], dir);
    assert.ok(r.success, r.error);
    assert.equal(JSON.parse(r.output).verdict, 'consistent');
  });
});

describe('#5762 one Traceability slice for REQUIREMENTS.md', () => {
  const REQ_TABLE = '| Requirement | Phase | Status |\n| --- | --- | --- |\n| AUTH-01 | 1 | Pending |\n| AUTH-02 | 2 | Pending |\n';
  const OUT_OF_SCOPE = '| Feature | Reason |\n| --- | --- |\n| Mobile | later |\n';
  const byReq = (id) => (_row, _index, idCell) => idCell.trim() === id;
  const flip = (text, id) => updateTraceabilityCell(text, byReq(id), 'Status', ' Complete ');

  test('## Traceability and ## Traceability Status both scope the write', () => {
    for (const heading of ['## Traceability', '## Traceability Status']) {
      const res = flip(`# Reqs\n\n## Out of Scope\n\n${OUT_OF_SCOPE}\n${heading}\n\n${REQ_TABLE}`, 'AUTH-02');
      assert.equal(res.ok, true, heading);
      assert.ok(res.value.includes('| AUTH-02 | 2 | Complete |'), heading);
      assert.ok(res.value.includes(OUT_OF_SCOPE), `${heading}: the Out of Scope table keeps every byte`);
    }
  });

  test('no Traceability heading falls back to the whole text', () => {
    const res = flip(`# Reqs\n\n${REQ_TABLE}`, 'AUTH-01');
    assert.equal(res.ok, true);
    assert.ok(res.value.includes('| AUTH-01 | 1 | Complete |'));
  });

  test('a fenced ## Traceability example does not capture the write', () => {
    const fenced = `\`\`\`md\n## Traceability\n\n${REQ_TABLE.replace('Pending', 'Example')}\`\`\`\n`;
    const content = `# Reqs\n\n${fenced}\n## Traceability\n\n${REQ_TABLE}`;
    const res = flip(content, 'AUTH-01');
    assert.equal(res.ok, true);
    assert.ok(res.value.startsWith(`# Reqs\n\n${fenced}`), 'the fenced example keeps every byte');
    assert.ok(res.value.endsWith('| AUTH-01 | 1 | Complete |\n| AUTH-02 | 2 | Pending |\n'));
  });

  test('a row that is not in the Traceability table reports no matching row', () => {
    const res = flip(`## Traceability\n\n${REQ_TABLE}`, 'AUTH-99');
    assert.equal(res.ok, false);
  });
});

// #7265: a closed fence is an example. No writer of the Progress table removes, renumbers or writes a row in one.
describe('#7265 CLI writers leave fenced examples as they are', () => {
  let dir;
  const roadmapFile = () => path.join(dir, '.planning', 'ROADMAP.md');
  beforeEach(() => {
    dir = createFixture();
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v1.1\n---\n\n# State\n\n**Current Phase:** 03\n');
  });
  afterEach(() => cleanup(dir));

  const fence = (body) => `\`\`\`markdown\n${body}\`\`\`\n`;
  const roadmap = (ids, { example, heading = '## Progress\n\n', above = '' }) => [
    '# Roadmap',
    '',
    '## v1.1 Now',
    '',
    ...ids.map((i) => `- [ ] **Phase ${i}: P${i}**`),
    '',
    ...ids.map((i) => `### Phase ${i}: P${i}\n**Goal**: g\n`),
    `${heading}${above}${example}`,
    table(rowsOf(...ids.map((i) => [i, `P${i}`]))),
  ].join('\n');
  const phaseRows = (text) => text.slice(text.lastIndexOf('| Phase |')).split(/\r?\n/).filter((l) => /^\| \d/.test(l)).map((l) => l.split('|')[1].trim());
  // The write seam (`platformWriteSync`) can rewrite a CRLF document with LF, so line endings are folded before comparing.
  const fenceOf = (text) => {
    const lf = text.replace(/\r\n/g, '\n');
    return lf.slice(lf.indexOf('```markdown'), lf.indexOf('```', lf.indexOf('```markdown') + 3));
  };

  function write(content, command, eol) {
    const before = content.replace(/\n/g, eol);
    fs.writeFileSync(roadmapFile(), before);
    const result = runGsdTools(command, dir);
    assert.ok(result.success, result.error);
    return { before, after: fs.readFileSync(roadmapFile(), 'utf-8'), output: JSON.parse(result.output) };
  }

  const CASES = [
    { command: 'phase remove 4', ids: [3, 4, 5], rows: ['3. P3', '4. P5'] },
    { command: 'phase remove 3.1', ids: [3, 3.1, 3.2], rows: ['3. P3', '3.1. P3.2'] },
    { command: 'phase add Gamma', ids: [3, 4], rows: ['3. P3', '4. P4', '5. Gamma'] },
    { command: 'phase insert 3 Hotfix', ids: [3, 4], rows: ['3. P3', '3.1. Hotfix', '4. P4'] },
  ];
  for (const { command, ids, rows } of CASES) {
    for (const eol of ['\n', '\r\n']) {
      test(`${command} (${eol === '\n' ? 'LF' : 'CRLF'}): the fenced table is unchanged, the real one is written`, () => {
        const example = fence(table(rowsOf(...ids.map((i) => [i, 'Example']))));
        const { before, after } = write(roadmap(ids, { example }), command, eol);
        assert.equal(fenceOf(after), fenceOf(before));
        assert.deepEqual(phaseRows(after), rows);
      });
    }
  }

  test('phase remove leaves fenced checklist entries and plan references as they are', () => {
    const example = fence(`- [ ] **Phase 4: Example**\n- [ ] **Phase 5: Example**\n- [ ] 05-01-PLAN.md\n${table(rowsOf([4, 'Example'], [5, 'Example']))}`);
    const { before, after } = write(roadmap([3, 4, 5], { example }), 'phase remove 4', '\n');
    assert.equal(fenceOf(after), fenceOf(before));
    assert.deepEqual(phaseRows(after), ['3. P3', '4. P5']);
  });

  for (const command of ['phase add Gamma', 'phase insert 3 Hotfix']) {
    test(`${command} writes the real table below a fenced one when there is no Progress heading`, () => {
      const example = fence(table(rowsOf([3, 'Example'])));
      const { before, after, output } = write(roadmap([3, 4], { example, heading: '' }), command, '\n');
      assert.equal(output.progress_table, 'updated');
      assert.equal(fenceOf(after), fenceOf(before));
      assert.equal(phaseRows(after).length, 3);
    });
  }

  for (const command of ['phase remove 4', 'phase add Gamma']) {
    test(`${command} still writes a table below a fence that is never closed`, () => {
      const { after } = write(roadmap([3, 4], { example: '```\n\n' }), command, '\n');
      assert.equal(phaseRows(after).length, command === 'phase remove 4' ? 1 : 3);
    });

    test(`${command}: a fence line inside a comment does not hide the table below it`, () => {
      const content = `${roadmap([3, 4], { example: '', above: '<!--\n```\n-->\n\n' })}\n\`\`\`sh\nnpm test\n\`\`\`\n`;
      const { after } = write(content, command, '\n');
      assert.equal(phaseRows(after).length, command === 'phase remove 4' ? 1 : 3);
    });
  }

  // Every row below puts the fenced example first, above the real entries.
  const EXAMPLE = fence(`- [ ] **Phase 3: Example**\n- [ ] **Phase 9: Example**\n### Phase 9: Example\n${table(rowsOf([3, 'Example', '7/7', 'Example']))}`);
  const exampleFirst = (ids, { above = '', status } = {}) => [
    '# Roadmap',
    '',
    '## v1.1 Now',
    '',
    `${above}${EXAMPLE}`,
    ...ids.map((i) => `- [ ] **Phase ${i}: P${i}**`),
    '',
    ...ids.map((i) => `### Phase ${i}: P${i}\n**Goal**: g\n`),
    '## Progress',
    '',
    table(rowsOf(...ids.map((i) => [i, `P${i}`, '0/1', status]))),
  ].join('\n');
  const finishedPhase = (i) => {
    const phaseDir = path.join(dir, '.planning', 'phases', `0${i}-p${i}`);
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, `0${i}-01-PLAN.md`), '# plan\n');
    fs.writeFileSync(path.join(phaseDir, `0${i}-01-SUMMARY.md`), '# summary\n');
    fs.writeFileSync(path.join(phaseDir, `0${i}-VERIFICATION.md`), '---\nstatus: passed\n---\n');
  };

  for (const eol of ['\n', '\r\n']) {
    const name = eol === '\n' ? 'LF' : 'CRLF';

    for (const [command, entry] of [['phase add Gamma', /\*\*Phase 5: Gamma\*\*/], ['phase insert 3 Hotfix', /\*\*Phase 0?3\.1: Hotfix\*\*/]]) {
      test(`${command} (${name}): the entry is written outside the example, numbered from the real phases`, () => {
        const { before, after } = write(exampleFirst([3, 4]), command, eol);
        assert.equal(fenceOf(after), fenceOf(before));
        assert.match(after, entry);
      });
    }

    test(`roadmap update-plan-progress (${name}): the real bullet is ticked, not the example`, () => {
      finishedPhase(3);
      const { before, after } = write(exampleFirst([3, 4]), 'roadmap update-plan-progress 3', eol);
      assert.equal(fenceOf(after), fenceOf(before));
      assert.ok(after.includes('- [x] **Phase 3: P3**'), after);
    });

    test(`phase complete (${name}): the fenced table is not counted and is left as it is`, () => {
      finishedPhase(3);
      const { before, after, output } = write(exampleFirst([3, 4]), 'phase complete 3', eol);
      assert.equal(fenceOf(after), fenceOf(before));
      assert.equal(output.next_phase, '4');
      assert.ok(after.includes('- [x] **Phase 3: P3**'), after);
      assert.match(after, /\| 3\. P3 \| 1\/1 \| Complete/);
    });
  }

  test('phase complete still ticks the phase when a fence line sits inside a comment above an example', () => {
    finishedPhase(3);
    const { after } = write(exampleFirst([3, 4], { above: '<!--\n```\n-->\n\n' }), 'phase complete 3', '\n');
    assert.ok(after.includes('- [x] **Phase 3: P3**'), after);
  });

  test('phase remove edits the table below a comment that is never closed', () => {
    const content = roadmap([3, 4], { example: fence('x\n'), heading: '<!-- draft note\n\n## Progress\n\n' });
    const { after } = write(content, 'phase remove 4', '\n');
    assert.deepEqual(phaseRows(after), ['3. P3']);
  });

  test('roadmap analyze: a stray fence does not take roadmap_record from the table', () => {
    const content = exampleFirst([3], { status: 'Complete' }).replace(EXAMPLE, '```\n\n');
    const { output } = write(content, 'roadmap analyze', '\n');
    assert.deepEqual(output.roadmap_record, { 3: false });
  });

  for (const [label, above] of [['a fence line inside a comment', '<!--\n```\n-->\n\n'], ['a fence that is never closed', '```\n\n']]) {
    test(`roadmap analyze lists the phases below ${label}`, () => {
      const content = exampleFirst([3, 4]).replace(EXAMPLE, above);
      const { output } = write(content, 'roadmap analyze', '\n');
      assert.deepEqual(output.phases.map((p) => p.number), ['3', '4']);
    });
  }

  for (const command of ['init manager', 'stats json']) {
    test(`${command} lists no phase from a fenced example`, () => {
      const { output } = write(exampleFirst([3, 4]), command, '\n');
      assert.deepEqual(output.phases.map((p) => Number(p.number)), [3, 4]);
    });
  }

  // A fence opened on a list line: its indented closer is no opener, so the phase below it is never hidden.
  const LIST_FENCES = {
    bullet: { open: '- ```sh', pad: '  ', below: ['```sh', 'ls', '```', ''] },
    numbered: { open: '1. ```sh', pad: '   ', below: ['```sh', 'ls', '```', ''] },
    'text before the run': { open: '- Run: ```sh', pad: '  ', below: ['```sh', 'ls', '```', ''] },
    'no later block': { open: '- ```sh', pad: '  ', below: [] },
  };
  const listFence = ({ open, pad, below }) => [
    '# Roadmap', '', '## v1.1 Now', '',
    '### Phase 3: P3', '**Goal**: g', '',
    open, `${pad}npm test`, `${pad}\`\`\``, '',
    '### Phase 4: P4', '**Goal**: h', '',
    ...below,
    '## Progress', '',
    table(rowsOf([3, 'P3'], [4, 'P4'])),
  ].join('\n');

  for (const [shape, parts] of Object.entries(LIST_FENCES)) {
    for (const eol of ['\n', '\r\n']) {
      const label = `list fence, ${shape} (${eol === '\n' ? 'LF' : 'CRLF'})`;

      test(`phase remove, ${label}: the phase below it keeps its section and row`, () => {
        const { after } = write(listFence(parts), 'phase remove 3', eol);
        assert.match(after, /### Phase 3: P4\r?\n\*\*Goal\*\*: h/);
        assert.deepEqual(phaseRows(after), ['3. P4']);
      });

      test(`roadmap get-phase, ${label}: the phase below it is found`, () => {
        const { output } = write(listFence(parts), 'roadmap get-phase 4', eol);
        assert.equal(output.found, true);
        assert.equal(output.goal, 'h');
        assert.match(output.section, /^### Phase 4: P4/);
      });

      test(`roadmap analyze, ${label}: the phase below it is listed and recorded`, () => {
        const { output } = write(listFence(parts), 'roadmap analyze', eol);
        assert.deepEqual(output.phases.map((p) => p.number), ['3', '4']);
        assert.deepEqual(output.roadmap_record, { 3: false, 4: false });
      });

      test(`phase add, ${label}: the number below it is in use`, () => {
        const { output } = write(listFence(parts), 'phase add Gamma', eol);
        assert.equal(output.phase_number, 5);
      });

      test(`milestone complete, ${label}: the unstarted phase below it refuses`, () => {
        finishedPhase(3);
        fs.writeFileSync(roadmapFile(), listFence(parts).replace(/\n/g, eol));
        const result = runGsdTools('milestone complete v1.1 --dry-run', dir);
        assert.ok(!result.success);
        assert.match(result.error, /unstarted phase/);
      });
    }
  }

  // The fields of a phase's own section are read from the original text, code block or not.
  const fencedFields = ['# Roadmap', '', '## v1.1 Now', '', '- [ ] **Phase 3: P3**', '', '### Phase 3: P3', '', '```', '**Mode:** mvp', '**Goal**: Fenced goal', '**Depends on**: Nothing', '**Requirements**: REQ-01', '```', '', '## Progress', '', table(rowsOf([3, 'P3']))].join('\n');

  test('phase mvp-mode reads Mode from a code block of the section', () => {
    const { output } = write(fencedFields, 'phase mvp-mode 3', '\n');
    assert.equal(output.roadmap_mode, 'mvp');
  });

  test('init verify-work reads Mode from a code block of the section', () => {
    finishedPhase(3);
    const { output } = write(fencedFields, 'init verify-work 3', '\n');
    assert.ok(output.section_manifest.included.includes('mvp-uat-framing'), JSON.stringify(output.section_manifest));
  });

  test('phase remove under the bracket convention keeps the phase below a list fence', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"phase_id_convention":"bracket","project_code":"CK"}');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n\n# State\n');
    for (const name of ['CK.02-03-alpha', 'CK.02-04-beta']) fs.mkdirSync(path.join(dir, '.planning', 'phases', name), { recursive: true });
    const content = listFence(LIST_FENCES.bullet)
      .replace('## v1.1 Now', '## [CK.02] v2.0 Now')
      .replace('### Phase 3: P3', '### [CK.02] 03: P3')
      .replace('### Phase 4: P4', '### [CK.02] 04: P4');
    const { after } = write(content, 'phase remove 3', '\n');
    assert.match(after, /### \[CK\.02\] 03: P4\n\*\*Goal\*\*: h/);
    assert.ok(after.includes('## Progress'), after);
  });

  test('state json counts the real bullet under ## Phases, not the fenced one', () => {
    const content = '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: Real**\n\n```\n- [ ] **Phase 9: Example**\n```\n';
    const { output } = write(content, 'state json', '\n');
    assert.equal(output.progress.total_phases, 1);
  });

  for (const [label, content, warnings] of [
    ['a fenced example heading only', '# Roadmap\n\n```\n### Phase 9: Example\n```\n', 0],
    ['a real heading below a stray fence line', '# Roadmap\n\n```\n\n### Phase 1: A\n', 1],
  ]) {
    test(`the free-form warning with ${label}: ${warnings}`, (t) => {
      fs.writeFileSync(roadmapFile(), content);
      const warn = t.mock.method(console, 'warn', () => {});
      getMilestonePhaseFilter(resolveProjectContext(dir), null, 'milestone-prefixed');
      assert.equal(warn.mock.calls.filter((c) => String(c.arguments[0]).includes('free-form ROADMAP.md')).length, warnings);
    });
  }

  test('update-plan-progress keeps a stale plan row that has an indented fence below it', () => {
    const phaseDir = path.join(dir, '.planning', 'phases', '03-p3');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '# plan\n');
    const rows = ['- [ ] 03-02-PLAN.md', '  ```sh', '  npm test', '  ```'].join('\n');
    const content = `# Roadmap\n\n## v1.1 Now\n\n- [ ] **Phase 3: P3**\n\n### Phase 3: P3\n**Plans:** 1 plans\n\n- [ ] 03-01-PLAN.md\n${rows}\n\n## Progress\n\n${table(rowsOf([3, 'P3']))}`;
    const { after } = write(content, 'roadmap update-plan-progress 3', '\n');
    assert.ok(after.includes(rows), after);
  });

  test('init manager reads goal and depends_on from a code block of the section', () => {
    const { output } = write(fencedFields, 'init manager', '\n');
    assert.equal(output.phases[0].goal, 'Fenced goal');
    assert.equal(output.phases[0].depends_on, 'Nothing');
  });

  test('phase complete ticks a requirement named in a code block of the section', () => {
    finishedPhase(3);
    const requirements = path.join(dir, '.planning', 'REQUIREMENTS.md');
    fs.writeFileSync(requirements, '# Requirements\n\n- [ ] **REQ-01**: thing\n');
    write(fencedFields, 'phase complete 3', '\n');
    assert.match(fs.readFileSync(requirements, 'utf-8'), /- \[x\] \*\*REQ-01\*\*/);
  });

  test('phase complete shows no placeholder', () => {
    finishedPhase(3);
    fs.writeFileSync(path.join(dir, '.planning', 'REQUIREMENTS.md'), '# Requirements\n\n- [ ] **REQ-01**: thing\n');
    const content = fencedFields.replace('```\n**Mode:**', '**Requirements**: Deferred\n```\n**Mode:**');
    const { output } = write(content, 'phase complete 3', '\n');
    assert.ok(!JSON.stringify(output).includes('gsd-masked-fence'), JSON.stringify(output));
  });

  test('phase add takes a description that holds the placeholder text', () => {
    const { after } = write(exampleFirst([3, 4]), 'phase add {gsd-masked-fence-0-0}', '\n');
    assert.ok(after.includes('**Phase 5: {gsd-masked-fence-0-0}**'), after);
    assert.equal(after.split('```markdown').length, 2);
  });

  test('a delimiter line that also ends a comment keeps the end', () => {
    const content = exampleFirst([3], { status: 'Complete' }).replace(EXAMPLE, `<!--\n\`\`\`\nold\n\`\`\` -->\n\n${EXAMPLE}`);
    const { output } = write(content, 'roadmap analyze', '\n');
    assert.deepEqual(output.roadmap_record, { 3: true });
  });

  test('roadmap upgrade plans no edit for a fenced example heading', () => {
    const content = '# Roadmap\n\n## v1.0 Now\n\n```\n### Phase 9: Example\n```\n\n### Phase 1: A\n**Goal**: g\n';
    const { output } = write(content, 'roadmap upgrade --convention milestone-prefixed', '\n');
    assert.deepEqual(output.roadmapEdits.map((e) => e.to), ['### Phase 1-01: A']);
  });
});
