'use strict';

// #6506: phase.insert left the Progress table and the execution-order line behind, state.patch took a status note
// after an em dash for the phase name and refused a frontmatter key without a reason, and the insert-phase workflow
// reported success without reading the result back.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { parsePhaseFromProse, isPlannedPhaseStatusPhrase } = require('../gsd-core/bin/lib/phase-id.cjs');

const ROADMAP = (order = '1 → 2 → 3', rows = ['| 1. Parser | 0/2 | Not started | - |', '| 2. Printable Output | 0/1 | Not started | - |', '| 3. CLI Polish | 0/1 | Not started | - |'], header = '| Phase | Plans Complete | Status | Completed |\n|-------|----------------|--------|-----------|') => `# Roadmap

## Phases

- [ ] **Phase 1: Parser**
- [ ] **Phase 2: Printable Output**
- [ ] **Phase 3: CLI Polish**

## Phase Details

### Phase 1: Parser
**Goal**: Parse
**Depends on**: Nothing
**Plans**: 0 plans

### Phase 2: Printable Output
**Goal**: Print
**Depends on**: Phase 1
**Plans**: 0 plans

### Phase 3: CLI Polish
**Goal**: Polish
**Depends on**: Phase 2
**Plans**: 0 plans

## Progress

**Execution Order:**
Phases execute in numeric order: ${order}

${header}
${rows.join('\n')}
`;

const NO_TABLE = ROADMAP().split('## Progress')[0];

describe('#6506 phase.insert writes the Progress table row and the execution-order entry', () => {
  let dir;
  const write = (text) => fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), text);
  const read = () => fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf8');
  const insert = (after, name) => {
    const r = runGsdTools(['query', 'phase.insert', after, name], dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };
  const tableRows = () => read().split('\n').filter((l) => /^\|\s*\d/.test(l));

  beforeEach(() => { dir = createTempProject('gsd-6506-'); });
  afterEach(() => cleanup(dir));

  test('[happy] the row lands between its neighbours and the order line names the phase', () => {
    write(ROADMAP());
    const result = insert('1', 'Hotfix pass');
    assert.equal(result.progress_table, 'updated');
    assert.equal(result.execution_order, 'updated');
    assert.deepEqual(tableRows().map((l) => l.split('|')[1].trim()), ['1. Parser', '1.1. Hotfix pass', '2. Printable Output', '3. CLI Polish']);
    assert.match(read(), /^Phases execute in numeric order: 1 → 1\.1 → 2 → 3$/m);
    assert.match(tableRows()[1], /\| 0\/0 \| Not started \|/);
  });

  test('[boundary] inserting after the last phase appends the row and the order entry', () => {
    write(ROADMAP());
    insert('3', 'Late fix');
    assert.deepEqual(tableRows().map((l) => l.split('|')[1].trim()).at(-1), '3.1. Late fix');
    assert.match(read(), /^Phases execute in numeric order: 1 → 2 → 3 → 3\.1$/m);
  });

  test('[negative] a roadmap without a Progress table gets none, and the response says so', () => {
    write(NO_TABLE);
    const result = insert('1', 'Hotfix pass');
    assert.equal(result.progress_table, 'not updated');
    assert.ok(!read().includes('|'), 'no table was invented');
  });

  test('[negative] a milestone-grouped table is left alone and reported', () => {
    const grouped = ROADMAP(
      '1 → 2 → 3',
      ['| v1.0 | 1. Parser | 0/2 | Not started | - |', '| v1.0 | 2. Printable Output | 0/1 | Not started | - |', '| v1.0 | 3. CLI Polish | 0/1 | Not started | - |'],
      '| Milestone | Phase | Plans Complete | Status | Completed |\n|-----------|-------|----------------|--------|-----------|',
    );
    write(grouped);
    const result = insert('1', 'Hotfix pass');
    assert.equal(result.progress_table, 'not updated');
    assert.equal(read().split('\n').filter((l) => l.startsWith('| v1.0')).length, 3);
  });

  test('[negative] an order line that is not a plain id list is left as written; the row is still written', () => {
    write(ROADMAP('1 → 2 → three'));
    const result = insert('1', 'Hotfix pass');
    assert.equal(result.progress_table, 'updated');
    assert.equal(result.execution_order, 'not updated');
    assert.match(read(), /^Phases execute in numeric order: 1 → 2 → three$/m);
    assert.equal(tableRows().length, 4);
  });

  test('[independence] an order line outside the Progress section is not the one edited', () => {
    const doc = ROADMAP().replace('## Phase Details', 'Phases execute in numeric order: 1 → 2 → 3 (older note)\n\n## Phase Details');
    write(doc);
    insert('1', 'Hotfix pass');
    assert.match(read(), /^Phases execute in numeric order: 1 → 2 → 3 \(older note\)$/m);
    assert.match(read(), /^Phases execute in numeric order: 1 → 1\.1 → 2 → 3$/m);
  });

  test('[independence] a CRLF roadmap gets the order entry too', () => {
    write(ROADMAP().replace(/\n/g, '\r\n'));
    const result = insert('1', 'Hotfix pass');
    assert.equal(result.execution_order, 'updated');
    assert.match(read(), /^Phases execute in numeric order: 1 → 1\.1 → 2 → 3\r?$/m);
  });

  test('[happy] phase add and phase add-batch write the row and the order entry as well', () => {
    write(ROADMAP());
    const added = JSON.parse(runGsdTools(['query', 'phase.add', 'Docs sweep'], dir).output);
    assert.equal(added.progress_table, 'updated');
    assert.equal(added.execution_order, 'updated');
    assert.match(read(), /^Phases execute in numeric order: 1 → 2 → 3 → 4$/m);
    assert.deepEqual(tableRows().map((l) => l.split('|')[1].trim()).at(-1), '4. Docs sweep');
    const batch = JSON.parse(runGsdTools(['query', 'phase.add-batch', '--descriptions', JSON.stringify(['Alpha', 'Beta'])], dir).output);
    assert.deepEqual(batch.phases.map((p) => p.progress_table), ['updated', 'updated']);
    assert.match(read(), /^Phases execute in numeric order: 1 → 2 → 3 → 4 → 5 → 6$/m);
  });

  test('[independence] a table that spells its ids padded gets the new id padded', () => {
    write(ROADMAP('01 → 02 → 03', ['| 01. Parser | 0/2 | Not started | - |', '| 02. Printable Output | 0/1 | Not started | - |', '| 03. CLI Polish | 0/1 | Not started | - |']));
    insert('1', 'Hotfix pass');
    assert.match(tableRows()[1], /^\| 01\.1\. Hotfix pass /);
    assert.match(read(), /^Phases execute in numeric order: 01 → 01\.1 → 02 → 03$/m);
  });
});

describe('#6506 parenNameAfterPhaseId names the phase from a parenthetical attached to its id', () => {
  const { parenNameAfterPhaseId } = require('../gsd-core/bin/lib/phase-id.cjs');

  test('[happy] the parenthetical on the id is the name, whatever note follows the dash', () => {
    assert.equal(parenNameAfterPhaseId('01.1 (Hotfix pass) — not planned yet. Phase 1 closed'), 'Hotfix pass');
    assert.equal(parenNameAfterPhaseId('Phase 4 (Printable Output)'), 'Printable Output');
  });

  test('[control] asides, absent parentheticals and a mid-text parenthetical give no name', () => {
    for (const aside of ['4 (complete) — Printable Output', '3 (v1.0) — Foo', '12 (2 of 3 plans) — Name', '4 — Printable Output (aside)', '4 — COMPLETE', '4 (ready to execute) — x', '', null]) {
      assert.equal(parenNameAfterPhaseId(aside), null, String(aside));
    }
  });

  test('[control] the shared parser keeps the dash-name precedence #2821 chose', () => {
    assert.equal(parsePhaseFromProse('4 (Printable Output) — Real Name').name, 'Real Name');
    assert.equal(parsePhaseFromProse('4 — Printable Output (aside)').name, 'Printable Output');
  });

  test('[property] N (name) — note yields name for any non-status name', () => {
    const word = fc.stringMatching(/^[A-Za-z][A-Za-z ]{0,18}[A-Za-z]$/).filter((w) => !/^(complete|executing|not started|planning|planned|ready.*|done|in progress|blocked|paused|verifying)$/i.test(w) && !isPlannedPhaseStatusPhrase(w));
    const tail = fc.stringMatching(/^[a-z][a-z .]{2,30}[a-z]$/);
    fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), word, tail, (n, name, note) => {
      assert.equal(parenNameAfterPhaseId(`${n} (${name}) — ${note}`), name.trim());
    }));
  });
});

describe('#6506 state.patch', () => {
  let dir;
  beforeEach(() => {
    dir = createTempProject('gsd-6506p-');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nstopped_at: Phase 1 done\n---\n\n# Project State\n\n## Current Position\n\nPhase: 1 of 3\nStatus: Executing\n\n## Session\n\nStopped At: Phase 1 done\n');
  });
  afterEach(() => cleanup(dir));
  const patch = (obj) => {
    const r = runGsdTools(['query', 'state.patch', JSON.stringify(obj)], dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };

  test('[happy] a frontmatter key that is not written comes back with the reason `state update` gives', () => {
    const result = patch({ stopped_at: 'Inserted 01.1' });
    assert.deepEqual(result.failed, ['stopped_at']);
    assert.match(result.reasons.stopped_at, /body-derived frontmatter key.*state update "Stopped At"/);
  });

  test('[negative] nothing failed means no reasons key', () => {
    const result = patch({ Status: 'Planning' });
    assert.deepEqual(result.failed, []);
    assert.ok(!('reasons' in result));
  });

  test('[happy] the issue repro stores the parenthetical as the phase name', () => {
    patch({ Phase: '01.1 (Hotfix pass) — not planned yet. Phase 1 closed' });
    const state = fs.readFileSync(path.join(dir, '.planning', 'STATE.md'), 'utf8');
    assert.match(state, /^current_phase_name: Hotfix pass$/m);
  });
});
