'use strict';

/**
 * #6785 review r3 — the declared-phase total behind progress.total_phases is read by the
 * SAME owners as `roadmap analyze` (the checklist entry grammar, the sentinel predicate, the
 * occurrence key), so the two agree on every row of ROWS. PINNED_DIFFERENCES lists the shapes
 * where they differ on purpose. A02, A07 and A19 (fenced examples, repeated table rows) agree
 * since open-gsd/gsd-core#7265 and are rows of ROWS. The oracle is `roadmap analyze` phase_count run through
 * the CLI; state reports max(on-disk dirs in the window, declared), and the ROWS fixtures
 * default to the one on-disk dir 03-alpha, and the property writes one on-disk dir for its
 * first declared id, so that dir belongs to the milestone and the expected total is
 * max(analyze, 1), except a row that sets `total` (X5d: no on-disk dir, so total 0).
 *
 * Both state readers are checked per row: the read path (`state json`, `state begin-phase`)
 * and the sync path (`state sync` derives its Progress bar from the same total: one of N
 * complete is floor(100 / N) percent).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const { ROWS, PINNED_DIFFERENCES, readTotals, syncPercent, syncTotals, build, tail } = require('./helpers/6785-parity-rows.cjs');

describe('#6785 r3: state total_phases agrees with roadmap analyze', () => {
  for (const row of ROWS) {
    test(`${row.name}: read and sync paths equal analyze`, () => {
      const { analyze, json, beginPhase } = readTotals(row);
      assert.equal(analyze, row.analyze, 'fixture: analyze phase_count');
      // A row with no phase directory has nothing for state's max(dirs, declared) to floor at.
      const expected = row.total ?? Math.max(analyze, 1);
      assert.equal(json, expected, 'state json');
      assert.equal(beginPhase, expected, 'state begin-phase');
      const sync = syncTotals(row);
      assert.equal(sync.total, expected, 'state sync total_phases');
      if (!row.percentWithheld) assert.equal(sync.percent, Math.floor(100 / expected), 'state sync percent');
    });
  }

  for (const row of PINNED_DIFFERENCES) {
    test(`pinned difference, ${row.name}`, () => {
      const { analyze, json, beginPhase } = readTotals(row);
      // Both sides of the pair, so a drift of either one (state or analyze) fails here.
      assert.equal(analyze, row.analyze, 'roadmap analyze phase_count (pinned)');
      assert.equal(json, row.state, 'state json total (pinned)');
      assert.equal(beginPhase, row.state, 'state begin-phase total (pinned)');
      assert.equal(syncTotals(row).total, row.state, 'state sync total_phases (pinned)');
      assert.notEqual(analyze, json, 'a pinned row must still differ; delete the pin once the sides agree');
    });
  }
});

describe('#6785 r3: generated bullet, heading and sentinel variants', () => {
  const idsArb = fc.uniqueArray(fc.integer({ min: 3, max: 14 }), { minLength: 1, maxLength: 6 }).map((ns) => ns.map(String));
  const formArb = fc.constantFrom('checklist', 'plain', 'checklist+deferral');
  const sentinelArb = fc.constantFrom(null, '### Phase 999.1: Icebox', '### Phase 0: Setup');

  test('property: state read and sync totals equal max(roadmap analyze, 1)', () => {
    fc.assert(
      fc.property(idsArb, formArb, sentinelArb, (ids, form, sentinel) => {
        const lines = [];
        if (sentinel) lines.push(sentinel, '');
        for (const i of ids) lines.push(form === 'plain' ? `- **Phase ${i}: P${i}** - declared` : `- [ ] **Phase ${i}: P${i}**`);
        if (form === 'checklist+deferral') lines.push('', '**Deferred to v2.0:**', '- **Phase 90: Later** - moved out');
        // The one on-disk dir must belong to the milestone (its phase has a detail heading), else
        // state's dir scan drops it and the max(dirs, declared) floor of 1 does not apply.
        const row = { roadmap: build([...lines, ...tail(ids)]), dirs: [`${ids[0].padStart(2, '0')}-alpha`] };
        const { analyze, json, beginPhase } = readTotals(row);
        const expected = Math.max(analyze, 1);
        assert.equal(json, expected, `state json for ${form} ${sentinel ?? ''} ${ids.join(',')}`);
        assert.equal(beginPhase, expected, 'state begin-phase');
        assert.equal(syncPercent(row), Math.floor(100 / expected), 'state sync percent');
      }),
      { numRuns: 12 },
    );
  });
});
