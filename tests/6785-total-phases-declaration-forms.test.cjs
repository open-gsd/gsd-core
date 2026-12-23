'use strict';

/**
 * #6785 — progress.total_phases counts a milestone window's declared phases
 * whatever form declares them (heading, checklist bullet, table row), and agrees
 * with `roadmap analyze` phase_count for the same ROADMAP.
 *
 * Before the fix the state counter read ATX headings only, so a window whose
 * phases were checklist bullets / table rows (detail headings living after the
 * next milestone heading) reported the on-disk phase-dir count instead.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { renderRoadmap, renderBracketRoadmap } = require('./helpers/6785-roadmap-layouts.cjs');

function writeProject(tmpDir, roadmap, { dirs = ['03-alpha'], storedTotal = null, completeFirst = false, config = null } = {}) {
  const planning = path.join(tmpDir, '.planning');
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmap);
  if (config) fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
  for (const name of dirs) {
    const dir = path.join(planning, 'phases', name);
    fs.mkdirSync(dir, { recursive: true });
    // Bracket dirs are `GSD.01-03-alpha`: the plan prefix is the first two parts.
    const prefix = name.split('-').slice(0, name.startsWith('GSD') ? 2 : 1).join('-');
    fs.writeFileSync(path.join(dir, `${prefix}-01-PLAN.md`), '# plan\n');
    if (completeFirst && name === dirs[0]) {
      fs.writeFileSync(path.join(dir, `${prefix}-01-SUMMARY.md`), '# summary\n');
      fs.writeFileSync(path.join(dir, `${prefix}-VERIFICATION.md`), ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'));
    }
  }
  const fm = ['---', 'milestone: v1.1', 'milestone_name: Next', 'status: planning'];
  if (storedTotal !== null) fm.push('progress:', `  total_phases: ${storedTotal}`);
  fm.push('---', '', '# Project State', '', '**Current Phase:** 03', '**Status:** Planning', '');
  fs.writeFileSync(path.join(planning, 'STATE.md'), fm.join('\n'));
}

function stateTotals(tmpDir) {
  const r = runGsdTools(['state', 'json'], tmpDir);
  assert.ok(r.success, `state json failed: ${r.error}`);
  const p = JSON.parse(r.output).progress;
  return { total: Number(p.total_phases), percent: Number(p.percent) };
}

function analyzeCount(tmpDir) {
  const r = runGsdTools(['roadmap', 'analyze'], tmpDir);
  assert.ok(r.success, `roadmap analyze failed: ${r.error}`);
  return JSON.parse(r.output).phase_count;
}

function frontmatterTotal(tmpDir) {
  const text = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
  const line = text.split(/\r?\n/).find((l) => /^\s+total_phases:/.test(l));
  return line ? Number(line.split(':')[1]) : null;
}

const IDS = ['3', '3.1', '4'];

describe('#6785 total_phases across declaration forms', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject('gsd-6785-'); });
  afterEach(() => cleanup(tmpDir));

  for (const layout of ['headings', 'checklist', 'table', 'mixed']) {
    test(`${layout}: state json total equals declared count and roadmap analyze`, () => {
      writeProject(tmpDir, renderRoadmap(layout, IDS));
      assert.equal(analyzeCount(tmpDir), 3);
      assert.equal(stateTotals(tmpDir).total, 3);
    });

    test(`${layout}: state begin-phase writes the declared total`, () => {
      writeProject(tmpDir, renderRoadmap(layout, IDS));
      const r = runGsdTools(['state', 'begin-phase', '--phase', '3', '--name', 'Alpha'], tmpDir);
      assert.ok(r.success, `begin-phase failed: ${r.error}`);
      assert.equal(frontmatterTotal(tmpDir), 3);
    });

    // state sync derives the Progress bar from its own total (src/state.cts
    // cmdStateSync): 1 of 3 declared phases complete is 33%, 1 of 1 is 100%.
    test(`${layout}: state sync derives percent from the declared total, same as state json`, () => {
      writeProject(tmpDir, renderRoadmap(layout, IDS), { completeFirst: true });
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      fs.appendFileSync(statePath, 'Progress: [░░░░░░░░░░] 0%\n');
      const r = runGsdTools(['state', 'sync'], tmpDir);
      assert.ok(r.success, `state sync failed: ${r.error}`);
      assert.match(fs.readFileSync(statePath, 'utf8'), /^Progress: \[███░░░░░░░\] 33%$/m);
      assert.deepEqual(stateTotals(tmpDir), { total: 3, percent: 33 });
    });
  }

  test('checklist: percent derives from the declared total (1 of 3 complete -> 33)', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS), { completeFirst: true });
    const { total, percent } = stateTotals(tmpDir);
    assert.equal(total, 3);
    assert.equal(percent, 33);
  });

  test('checklist without a sibling milestone heading is unchanged (control)', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { sibling: false }));
    assert.equal(stateTotals(tmpDir).total, 3);
    assert.equal(analyzeCount(tmpDir), 3);
  });

  test('retired (struck-through) bullet is excluded', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { retired: '3.1' }));
    assert.equal(stateTotals(tmpDir).total, 2);
    assert.equal(analyzeCount(tmpDir), 2);
  });

  test('sentinel bullets (Phase 0, Phase 999.1) are excluded', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { extraBullets: ['0: Zero', '999.1: Icebox'] }));
    assert.equal(stateTotals(tmpDir).total, 3);
    assert.equal(analyzeCount(tmpDir), 3);
  });

  test('sibling-milestone bullets are not counted', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { siblingBullets: ['5: Later', '6: Later 2'] }));
    assert.equal(stateTotals(tmpDir).total, 3);
    assert.equal(analyzeCount(tmpDir), 3);
  });

  test('a fenced example bullet inside the window is not counted', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { fencedExample: '9: Example' }));
    assert.equal(stateTotals(tmpDir).total, 3);
    // Pinned known difference (open-gsd/gsd-core#7265): `roadmap analyze` still counts the fenced example.
    assert.equal(analyzeCount(tmpDir), 4);
  });

  test('stored total above the declared count is not lowered by sync (unchanged)', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS), { storedTotal: 9 });
    const r = runGsdTools(['state', 'sync'], tmpDir);
    assert.ok(r.success, `state sync failed: ${r.error}`);
    assert.equal(frontmatterTotal(tmpDir), 9);
  });

  // Review r1 F2: an (INSERTED) tag on the bullet is part of the name, not a second phase.
  test('(INSERTED)-tagged bullet counts once and agrees with roadmap analyze', () => {
    writeProject(tmpDir, renderRoadmap('checklist', IDS, { inserted: '3.1' }));
    assert.equal(stateTotals(tmpDir).total, 3);
    assert.equal(analyzeCount(tmpDir), 3);
  });

  // Review r1 MAJOR 1: bullets and tables declare phases only when the window has
  // no phase headings (roadmap analyze's rule), so a heading layout keeps its
  // heading total whatever bullet or table beside it names another phase.
  describe('a window that declares headings ignores bullets and tables beside them', () => {
    const heading = (n) => [`### Phase ${n}: P${n}`, ''];
    test('a bold bullet deferring a sibling milestone phase is not counted', () => {
      const roadmap = [
        '# Roadmap', '', '## v1.0 MVP', '', ...heading(1), '## v1.1 Next', '', ...heading(4), ...heading(5),
        '**Deferred to v1.2:**', '- **Phase 7: Later thing** - moved out', '', '## v1.2 Later', '', ...heading(7),
      ].join('\n');
      writeProject(tmpDir, roadmap, { dirs: ['04-a'] });
      assert.equal(analyzeCount(tmpDir), 2);
      assert.equal(stateTotals(tmpDir).total, 2);
    });

    test('a named Progress table listing other milestones phases is not counted', () => {
      const roadmap = [
        '# Roadmap', '', '## v1.0 MVP', '', ...heading(1), ...heading(2), '## v1.1 Next', '', ...heading(4), ...heading(5),
        '## Progress', '', '| Phase | Name | Milestone | Status |', '|---|---|---|---|',
        '| 1 | A | v1.0 | Complete |', '| 2 | B | v1.0 | Complete |', '| 4 | D | v1.1 | Planned |', '| 5 | E | v1.1 | Planned |', '| 6 | F | v1.1 | Planned |', '',
      ].join('\n');
      writeProject(tmpDir, roadmap, { dirs: ['04-a'] });
      assert.equal(stateTotals(tmpDir).total, 2);
    });

    // tests/state-document.test.cjs "extra directories win via max()" shape.
    const FLAT = ['# Roadmap', '', ...[1, 2, 3, 4, 5, 6].map((n) => `## Phase ${n}: P${n}`), '', '- [ ] **Phase 7 — Extra**', ''].join('\n');
    test('flat heading roadmap with a 7th bullet and 6 dirs: total 6, same as roadmap analyze', () => {
      writeProject(tmpDir, FLAT, { dirs: ['01-a', '02-a', '03-a', '04-a', '05-a', '06-a'] });
      assert.equal(analyzeCount(tmpDir), 6);
      assert.equal(stateTotals(tmpDir).total, 6);
    });
    test('the same roadmap with 7 dirs: the on-disk count wins via max()', () => {
      writeProject(tmpDir, FLAT, { dirs: ['01-a', '02-a', '03-a', '04-a', '05-a', '06-a', '07-a'] });
      assert.equal(stateTotals(tmpDir).total, 7);
    });
  });

  // Review r1 MAJOR 2: the bracket (ADR-612) convention declares phases as bullets too.
  describe('bracket convention', () => {
    const config = { phase_id_convention: 'bracket', project_code: 'GSD' };
    const dirs = ['GSD.01-03-alpha'];
    test('bracket bullet-only milestone (details after the next milestone) counts its bullets, like roadmap analyze', () => {
      writeProject(tmpDir, renderBracketRoadmap('bullets', ['03', '04', '05']), { dirs, config });
      assert.equal(analyzeCount(tmpDir), 3);
      assert.equal(stateTotals(tmpDir).total, 3);
    });
    test('bracket heading milestone is unchanged (control)', () => {
      writeProject(tmpDir, renderBracketRoadmap('headings', ['03', '04', '05']), { dirs, config });
      assert.equal(analyzeCount(tmpDir), 3);
      assert.equal(stateTotals(tmpDir).total, 3);
    });
    test('a bracket bullet beside bracket headings is not counted', () => {
      const roadmap = renderBracketRoadmap('headings', ['03', '04']).replace('### 📋 v2.0', '- [ ] **[GSD.01] 09: Later**\n\n### 📋 v2.0');
      writeProject(tmpDir, roadmap, { dirs, config });
      assert.equal(stateTotals(tmpDir).total, 2);
    });
  });

  describe('boundary: declared count vs on-disk dir count (limit-1 / limit / limit+1)', () => {
    // Dirs outside the declared window are not milestone dirs, so the total is
    // max(in-window dirs, declared): declared 0/1/2/3 against one dir (03-alpha).
    for (const declared of [1, 2, 3]) {
      test(`declared ${declared} bullets, 1 dir -> total ${declared}`, () => {
        const ids = Array.from({ length: declared }, (_, i) => String(i + 3));
        writeProject(tmpDir, renderRoadmap('checklist', ids));
        assert.equal(stateTotals(tmpDir).total, declared);
      });
    }
    test('zero declared bullets falls back to the on-disk dir count', () => {
      writeProject(tmpDir, renderRoadmap('checklist', []));
      assert.equal(stateTotals(tmpDir).total, 1);
    });
  });
});

describe('#6785 parity with getMilestonePhaseFilter / scanMilestonePhaseIds', () => {
  const { scanMilestonePhaseIds } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
  for (const layout of ['headings', 'checklist', 'table', 'mixed']) {
    test(`${layout}: window phase-id set size equals state total`, () => {
      const tmpDir = createTempProject('gsd-6785p-');
      try {
        const roadmap = renderRoadmap(layout, IDS);
        writeProject(tmpDir, roadmap);
        // The active window ends at the v2.0 heading; the details after it are
        // outside it, so the declaring form inside the window is what both read.
        const window = roadmap.split('### 📋 v2.0')[0];
        assert.equal(scanMilestonePhaseIds(window, null).size, stateTotals(tmpDir).total);
      } finally {
        cleanup(tmpDir);
      }
    });
  }
});
