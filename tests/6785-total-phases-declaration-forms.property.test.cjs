'use strict';

/**
 * Property tests for #6785: the declared-phase total is invariant under the
 * declaring form (heading / checklist / table / bullets+headings) and under a
 * sibling milestone's phases, and follows `roadmap analyze`'s rule: bullets and
 * tables declare phases only when the window has no phase headings, so a window
 * with headings counts exactly its headings.
 *
 * The properties run the counter behind progress.total_phases in-process over
 * the active milestone window (the repo-default numRuns through the CLI would
 * spawn it twice per generated roadmap); one CLI example row pins that the
 * in-process counter and the shipped `state json` / `roadmap analyze` agree on
 * a generated mixed layout whose bullets are not a subset of its headings.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { renderRoadmap } = require('./helpers/6785-roadmap-layouts.cjs');
const { _countRoadmapPhaseHeadings } = require('../gsd-core/bin/lib/state.cjs');

// Distinct ids from a small pool of integers (4..22) with optional decimals,
// sorted so document order is stable. Phase 3 is always present: it is the
// on-disk dir, so total >= dirs holds.
const idsArb = fc
  .uniqueArray(fc.integer({ min: 4, max: 22 }), { maxLength: 12 })
  .chain((ints) => fc.tuple(fc.constant(ints), fc.subarray(['3.1', '3.2', '4.1'], { maxLength: 3 })))
  .map(([ints, decimals]) => ['3', ...decimals, ...ints.map(String)]);

// Bullet-only ids (30..60) never collide with idsArb, so the `mixed` layout's
// bullets are NOT a subset of its headings.
const extraArb = fc.uniqueArray(fc.integer({ min: 30, max: 60 }), { maxLength: 6 });

// The active milestone window: everything before the sibling v2.0 heading.
function window(roadmap) {
  return roadmap.split('### 📋 v2.0')[0];
}

function declaredTotal(roadmap) {
  return _countRoadmapPhaseHeadings(window(roadmap), null, new Set(), true, undefined);
}

function project(roadmap) {
  const tmpDir = createTempProject('gsd-6785f-');
  const planning = path.join(tmpDir, '.planning');
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmap);
  const dir = path.join(planning, 'phases', '03-alpha');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '03-01-PLAN.md'), '# plan\n');
  fs.writeFileSync(
    path.join(planning, 'STATE.md'),
    ['---', 'milestone: v1.1', 'milestone_name: Next', 'status: planning', '---', '', '# Project State', '', '**Current Phase:** 03', '**Status:** Planning', ''].join('\n'),
  );
  return tmpDir;
}

describe('#6785 declared total properties', () => {
  test('property: the declared total is the declaring form`s ids, whatever bullets sit beside headings', () => {
    fc.assert(
      fc.property(idsArb, extraArb, fc.constantFrom('headings', 'checklist', 'table', 'mixed'), (ids, extra, layout) => {
        // Only the `mixed` layout carries bullet-only ids; analyze reads them only
        // when there are no headings, so the oracle is the heading ids there.
        const extraBullets = layout === 'mixed' ? extra.map((n) => `${n}: Extra`) : [];
        assert.equal(declaredTotal(renderRoadmap(layout, ids, { extraBullets })), ids.length, `${layout} ${ids.join(',')} +${extraBullets.length}`);
      }),
    );
  });

  test('property: a named table of other phases beside the window`s headings never changes the total', () => {
    fc.assert(
      fc.property(idsArb, extraArb, (ids, extra) => {
        const table = ['| Phase | Name | Status |', '|---|---|---|', ...extra.map((n) => `| ${n} | X${n} | Planned |`), '', ''].join('\n');
        const roadmap = renderRoadmap('headings', ids).replace('### 📋 v2.0', `${table}### 📋 v2.0`);
        assert.equal(declaredTotal(roadmap), ids.length);
      }),
    );
  });

  test('example (CLI): mixed layout with bullet-only ids reads the heading ids in state json and roadmap analyze', () => {
    const tmpDir = project(renderRoadmap('mixed', ['3', '4'], { extraBullets: ['9: Extra', '12: Extra'] }));
    try {
      const s = runGsdTools(['state', 'json'], tmpDir);
      const a = runGsdTools(['roadmap', 'analyze'], tmpDir);
      assert.ok(s.success, s.error);
      assert.ok(a.success, a.error);
      assert.equal(Number(JSON.parse(s.output).progress.total_phases), 2);
      assert.equal(JSON.parse(a.output).phase_count, 2);
    } finally {
      cleanup(tmpDir);
    }
  });
});
